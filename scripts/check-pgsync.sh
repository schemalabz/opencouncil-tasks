#!/usr/bin/env bash
#
# check-pgsync.sh - Alert when the PGSync daemon crashes or logs errors
#
# Docker's restart policy brings a crashed daemon back within seconds, so
# `docker ps` shows it running whatever happened. This check compares the
# container's restart count and start time with the previous run, and scans
# the log written since then. ops/crontab runs it every 10 minutes.
#
# The first run records the state and alerts on nothing.
#
# Environment variables (set in .env or export):
#   ALERT_WEBHOOK_URL   - Discord/Slack webhook, as for check-wal.sh (optional)
#   PGSYNC_CONTAINER    - Container name (default: opencouncil-tasks-pgsync-1)
#   PGSYNC_CHECK_STATE  - State file (default: logs/.pgsync-check.state)
#
# Exit status: 0 healthy, 11 errors in the log, 12 the daemon is down or restarted,
# 3 the alert could not be sent. After a failed send the state stays as it was,
# so the next run reports the same incident again. ops/crontab names 11 and 12 as
# reported: bash gives 1 and 2 to a script that broke, and that needs its own alert.
set -euo pipefail

if [ -f .env ]; then set -a; . ./.env; set +a; fi
for dep in docker jq curl; do
  command -v "$dep" >/dev/null 2>&1 || { echo "check-pgsync.sh needs $dep"; exit 3; }
done
CONTAINER=${PGSYNC_CONTAINER:-opencouncil-tasks-pgsync-1}
STATE=${PGSYNC_CHECK_STATE:-logs/.pgsync-check.state}
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)

. "$(dirname "${BASH_SOURCE[0]}")/discord-alert.sh"
alert() {  # severity, title, message; fails when the webhook does not accept it
  send_alert "$1" "$2" "$3" "PGSync check" Container "$CONTAINER" Host "$(hostname)" \
    || { echo "[$NOW] could not send the alert to the webhook"; return 1; }
}

# A restart of Postgres itself (DigitalOcean maintenance, a failover) drops
# PGSync's connections and crashes it. Ask the database, with the daemon's
# own PG_URL, when it started (seconds since the epoch).
db_started_epoch() {
  timeout 30 docker exec "$CONTAINER" python -c '
import os, psycopg2
cur = psycopg2.connect(os.environ["PG_URL"], connect_timeout=10).cursor()
cur.execute("select extract(epoch from pg_postmaster_start_time())::bigint")
print(cur.fetchone()[0])' 2>/dev/null
}

if ! info=$(docker inspect -f '{{.RestartCount}} {{.State.Running}} {{.State.StartedAt}}' "$CONTAINER" 2>/dev/null); then
  echo "[$NOW] CRITICAL: container $CONTAINER does not exist"
  alert critical "🚨 PGSync daemon missing" "Container \`$CONTAINER\` does not exist." || exit 3
  exit 12
fi
read -r restarts running started <<<"$info"

mkdir -p "$(dirname "$STATE")"
if [ ! -s "$STATE" ]; then
  echo "$restarts $started $NOW" > "$STATE"
  echo "[$NOW] first run: recorded restarts=$restarts started=$started"
  exit 0
fi
read -r last_restarts last_started last_check < "$STATE"

# PGSync logs `<time>:ERROR:pgsync...` and Python tracebacks; its status line
# ("Sync ... Xlog: [n] => Db: [n] ...") is not an error.
errors=$(docker logs --since "$last_check" "$CONTAINER" 2>&1 | grep -E ':ERROR:|Traceback|:CRITICAL:' || true)
error_count=$(printf '%s' "$errors" | grep -c . || true)
last_error=$(printf '%s' "$errors" | tail -1 | cut -c1-500)

status=0
sent=true
if [ "$running" != true ]; then
  echo "[$NOW] CRITICAL: $CONTAINER is not running"
  alert critical "🚨 PGSync daemon down" "\`$CONTAINER\` is not running. Last error: ${last_error:-none in the log since $last_check}" || sent=false
  status=12
elif [ "$restarts" -gt "$last_restarts" ] || [ "$started" != "$last_started" ]; then
  title="🚨 PGSync daemon restarted"
  db_started=
  if db_epoch=$(db_started_epoch) && [[ "$db_epoch" =~ ^[0-9]+$ ]]; then
    db_started=$(date -u -d "@$db_epoch" +%Y-%m-%dT%H:%M:%SZ)
    if [ "$db_epoch" -gt "$(date -u -d "$last_check" +%s)" ]; then
      title="🚨 PGSync daemon restarted after a database restart"
      db_note="**The database restarted at $db_started** (DigitalOcean maintenance or a failover). "
    else
      db_note="The database has been up since $db_started. "
    fi
  else
    db_note="Could not read the database start time. "
  fi
  echo "[$NOW] CRITICAL: $CONTAINER restarted (restart count $last_restarts -> $restarts, started $started, database started ${db_started:-unknown})"
  alert critical "$title" "\`$CONTAINER\` restarted since $last_check (restart count $last_restarts → $restarts). ${db_note}A crash-and-restart re-reads its checkpoint, and changes during the restart can be lost. Last error: ${last_error:-none in the log}" || sent=false
  status=12
fi
if [ "$error_count" -gt 0 ] && [ "$status" = 0 ]; then
  echo "[$NOW] WARNING: $error_count error lines since $last_check"
  alert warning "⚠️ PGSync errors" "$error_count error lines since $last_check. Last: $last_error" || sent=false
  status=11
fi
[ "$status" = 0 ] && echo "[$NOW] ok: running, restarts=$restarts, no errors since $last_check"
[ "$sent" = true ] || exit 3
echo "$restarts $started $NOW" > "$STATE"
exit "$status"
