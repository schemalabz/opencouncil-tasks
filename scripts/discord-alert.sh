# shellcheck shell=bash
# Sourced by the scripts that alert from the host. It needs jq and curl.

# send_alert <critical|warning|ok> <title> <message> <footer> [<field name> <field value>]...
# Posts to ALERT_WEBHOOK_URL. Returns 0 when no webhook is set, and 1 when the
# webhook does not accept the alert, so the caller can report the same thing again.
# When Discord answers 429, curl waits as long as it asks and tries again, for up to 40 seconds.
send_alert() {
  [ -n "${ALERT_WEBHOOK_URL:-}" ] || return 0
  local color=16744448
  [ "$1" = critical ] && color=16711680
  [ "$1" = ok ] && color=3066993
  local title=$2 message=$3 footer=$4 payload
  shift 4
  payload=$(jq -n --arg title "$title" --arg description "$message" --arg footer "$footer" --argjson color "$color" \
    '{allowed_mentions: {parse: []}, embeds: [{title: $title, description: $description, color: $color,
       fields: [$ARGS.positional as $f | range(0; $f | length; 2) | {name: $f[.], value: ("`" + $f[. + 1] + "`"), inline: true}],
       footer: {text: $footer}}]}' --args "$@")
  # The webhook URL is a secret: curl reads it from a file, so the process list does not show it.
  curl -sf -o /dev/null --max-time 20 --retry 2 --retry-max-time 40 -X POST -H "Content-Type: application/json" \
    -d "$payload" -K <(printf 'url = "%s"\n' "$ALERT_WEBHOOK_URL")
}
