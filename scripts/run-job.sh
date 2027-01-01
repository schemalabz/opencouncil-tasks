#!/usr/bin/env bash
#
# run-job.sh - Run one job of ops/crontab: with a time limit, one line in the
# job log, and an alert when the job starts to fail and when it works again.
# See docs/scheduled-jobs.md.
#
#   ./scripts/run-job.sh <name> [options] -- <command> [arguments]
#
#   --limit <seconds>    Stop the command after this time (default 120).
#   --reported "<codes>" Exit codes with which the command tells that it found a
#                        problem and alerted by itself. They are not a failure of the job.
#
# Environment variables (set in .env or export):
#   ALERT_WEBHOOK_URL   - Discord webhook for the alerts (optional)
#   JOBS_DIR            - Folder of the job log and the state (default: job-logs)
#                         Not in logs/: the app's container can write there.
#
# The exit status is the one of the command, or 71 when the host did not let it start:
# the folder of the jobs or the lock cannot be made.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

NAME=${1:-}
[[ "$NAME" =~ ^[a-z][a-z0-9-]*$ ]] || { echo "usage: run-job.sh <name> [options] -- <command>" >&2; exit 64; }
shift
LIMIT=120 REPORTED=
while [ $# -gt 0 ]; do
  case $1 in
    --limit) LIMIT=${2:?}; shift 2 ;;
    --reported) REPORTED=${2:?}; shift 2 ;;
    --) shift; break ;;
    *) echo "run-job.sh: unknown option $1" >&2; exit 64 ;;
  esac
done
[ $# -gt 0 ] || { echo "run-job.sh: no command after --" >&2; exit 64; }

ENV_FILE=${ENV_FILE:-./.env}  # the tests set it, so that a real .env never reaches them
if [ -f "$ENV_FILE" ]; then set +u; set -a; . "$ENV_FILE"; set +a; set -u; fi
. ./scripts/discord-alert.sh

JOBS_DIR=${JOBS_DIR:-job-logs}
STATE=$JOBS_DIR/state/$NAME
umask 022

# One JSON line for each run, in the form of the server's own records
# (src/lib/structuredConsole.ts): the log collector ships it to PostHog.
log_run() {  # level, result, exit code, duration in ms; the message on stdin
  jq -Rsc --arg level "$1" --arg result "$2" --argjson code "$3" --argjson ms "$4" --arg job "$NAME" \
    --arg time "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" \
    '{level: $level, time: $time, msg: ("[job] " + $job + " " + $result + ": " + rtrimstr("\n")),
      "job.name": $job, "job.result": $result, "job.exit_code": $code, "job.duration_ms": $ms}' >> "$JOBS_DIR/jobs.log"
}

started=$(date +%s%3N)
# Only 75 means that the previous run holds the lock. Each other failure is one of the host,
# for example a read-only file system. The lock file is made first in a subshell, for the error text.
output=$({ mkdir -p "$JOBS_DIR/state" && : > "$STATE.lock"; } 2>&1) \
  && exec 9> "$STATE.lock" && output=$(flock -n -E 75 9 2>&1)
case $? in
  0)
    output=$(timeout --kill-after=10 "$LIMIT" "$@" 2>&1 9>&-)
    code=$? ;;
  75)
    echo "the previous run is not finished" | log_run warn skipped 0 0
    exit 0 ;;
  *)
    output="The command did not start: $output"
    code=71 ;;
esac
duration=$(($(date +%s%3N) - started))
if { [ "$code" = 124 ] || [ "$code" = 137 ]; } && [ "$duration" -ge $((LIMIT * 1000)) ]; then
  output="stopped after $LIMIT seconds. ${output}"
fi
# The command must not print a secret. If an error message does, it stays out of the log
# and the alert: the known values, and the password in any URL.
for secret in "${CRON_SECRET:-}" "${ALERT_WEBHOOK_URL:-}" "${PG_URL:-}"; do
  [ -n "$secret" ] && output=${output//"$secret"/[secret]}
done
output=$(sed -E 's#(://[^:/@[:space:]]*:)[^/[:space:]]+@#\1[secret]@#g' <<<"$output")
[ -t 1 ] && printf '%s\n' "$output"

if [ "$code" = 0 ]; then level=info result=ok
elif [[ " $REPORTED " == *" $code "* ]]; then level=warn result=problem
else level=error result=failed
fi
printf '%s' "$output" | log_run "$level" "$result" "$code" "$duration"

# The state of a job that fails: the time of the first failure, the count, and
# if the alert went out. A send that fails leaves the state, so the next run tries again.
# A state that no run touched for 8 days is of a job that was off since then.
since='' count=0 alerted=no
[ -n "$(find "$STATE.failing" -mtime -8 2>/dev/null)" ] && read -r since count alerted < "$STATE.failing"
[[ "$count" =~ ^[0-9]+$ ]] || count=0
if [ "$result" = failed ]; then
  since=${since:-$(date -u +%Y-%m-%dT%H:%MZ)}
  count=$((count + 1))
  footer="One alert until the job works again"
  # An old state can say that an alert went out, but nothing can record it for this failure.
  [ -w "$JOBS_DIR/state" ] || { alerted=no; footer="One alert for each run: the state of the job cannot be saved"; }
  if [ "$alerted" != yes ] && [ -n "${ALERT_WEBHOOK_URL:-}" ]; then
    # Discord cuts nothing: it refuses a description over 4096 characters.
    reason=${output:0:800}
    send_alert critical "🚨 Scheduled job fails: $NAME" "${reason:-(no output)}" "$footer" \
      Job "$NAME" "Exit code" "$code" "Failing since" "$since" Host "$(hostname)" && alerted=yes
  fi
  # Through a second file: on a full disk the old state stays, and is not emptied.
  echo "$since $count ${alerted:-no}" > "$STATE.new" && mv "$STATE.new" "$STATE.failing"
elif [ -e "$STATE.failing" ]; then
  if [ "$alerted" != yes ] || send_alert ok "✅ Scheduled job works again: $NAME" "It failed $count time(s) since $since." "Scheduled jobs" \
      Job "$NAME" Host "$(hostname)"; then
    rm -f "$STATE.failing"
  fi
fi
exit "$code"
