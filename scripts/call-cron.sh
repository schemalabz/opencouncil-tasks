#!/usr/bin/env bash
#
# call-cron.sh - Run one scheduled job of the opencouncil app: call its route
# /api/cron/<job> and print the summary that it answers. ops/crontab runs it
# through run-job.sh. By hand:
#
#   ./scripts/call-cron.sh poll-livestreams
#   ./scripts/call-cron.sh 'poll-livestreams?dryRun=true'
#
# Environment variables (set in .env or export):
#   CRON_TARGET_URL   - The deployment, for example https://opencouncil.gr
#   CRON_SECRET       - The same secret as the CRON_SECRET of that deployment
#   CRON_TIMEOUT      - Seconds to wait for the answer (default 90; Cloudflare gives up at 100)
#
# Exit status: 0 when the route answers with a success status.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ENV_FILE=${ENV_FILE:-./.env}
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
[[ "${1:-}" =~ ^[a-z-]+(\?[A-Za-z0-9=\&]+)?$ ]] || { echo "usage: call-cron.sh <job>" >&2; exit 64; }
: "${CRON_TARGET_URL:?is not set}" "${CRON_SECRET:?is not set}"

# The secret goes in on stdin, so the process list does not show it.
answer=$(printf 'Authorization: Bearer %s' "$CRON_SECRET" \
  | curl -sS --max-time "${CRON_TIMEOUT:-90}" -H @- -w '\n%{http_code}' "$CRON_TARGET_URL/api/cron/$1") || exit $?
status=${answer##*$'\n'}
body=${answer%$'\n'*}
if [[ "$status" != 2* ]]; then
  echo "HTTP $status: $body"
  exit 1
fi
echo "$body"
