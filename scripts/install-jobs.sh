#!/usr/bin/env bash
#
# install-jobs.sh - Install the scheduled jobs of this checkout on the host:
# ops/crontab as /etc/cron.d/opencouncil-tasks, and ops/logrotate.conf as
# /etc/logrotate.d/opencouncil-tasks. The production deploy runs it.
# See docs/scheduled-jobs.md.
#
#   ./scripts/install-jobs.sh --check     Show what an install changes, and change nothing.
#   ./scripts/install-jobs.sh             Install.
#   ./scripts/install-jobs.sh --replace   Install, and drop the edits that a person made on the host.
#
# HOST_ROOT is a prefix for the paths of the host, for the tests.
#
# Exit status: 0 installed or nothing to do, 1 --check found a difference, 2 a person must
# decide first: an edit or a removal on the host, or an old entry that would run a job two times,
# 74 a write failed: the next run continues from there.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

MODE=${1:-install}
[[ "$MODE" =~ ^(install|--check|--replace)$ ]] || { echo "usage: install-jobs.sh [--check|--replace]" >&2; exit 64; }
HOST_ROOT=${HOST_ROOT:-}
CRON=$HOST_ROOT/etc/cron.d/opencouncil-tasks
ROTATE=$HOST_ROOT/etc/logrotate.d/opencouncil-tasks
# What the last install wrote. A file that differs from it has an edit of a person.
# <file>.new is what an install was about to write when it stopped.
SAVED=$HOST_ROOT/var/lib/opencouncil-tasks

# Production and staging share the host, and only one of them has jobs.
app_dir=$(sed -n 's/^APP_DIR=//p' ops/crontab)
[ "$(pwd -P)" = "$app_dir" ] || [ -n "$HOST_ROOT" ] || { echo "ops/crontab is for $app_dir, and this is $(pwd -P)" >&2; exit 64; }

# The entries that this file replaces. cron would run both.
root_crontab() { if [ -n "$HOST_ROOT" ]; then cat "$HOST_ROOT/root-crontab"; else crontab -l; fi 2>/dev/null; }
old=$(root_crontab \
  | grep -v '^[[:space:]]*#' | grep -E '(poll-decisions-cron|poll-livestreams-cron|check-pgsync|check-wal|call-cron|run-job)\.sh' || true)
[ -e "$HOST_ROOT/etc/cron.weekly/docker-prune" ] && old+=${old:+$'\n'}/etc/cron.weekly/docker-prune
if [ -n "$old" ]; then
  echo "These old entries would run a job two times. Remove them first (crontab -e, or delete the file):"
  sed 's/^/  /' <<<"$old"
  exit 2
fi

differs=no edited=no
compare() {  # file of the repo, file on the host
  local saved=$SAVED/${1##*/}
  if cmp -s "$2" "$saved.new"; then saved+=.new; fi
  if [ -e "$saved" ] && [ ! -e "$2" ]; then
    edited=yes
    echo "A person removed $2 from the host since the last install."
  elif [ ! -e "$saved" ] && [ -e "$2" ] && ! cmp -s "$1" "$2"; then
    edited=yes
    echo "Nothing shows who wrote $2: the host has no copy of the last install."
  # An edit that the repo holds too is no reason to stop: merging it changes nothing.
  elif [ -e "$saved" ] && ! cmp -s "$2" "$saved" && ! git merge-file -p -q "$1" "$saved" "$2" 2>/dev/null | cmp -s - "$1"; then
    edited=yes
    echo "A person edited $2 on the host since the last install:"
    diff -u --label "last install" --label "on the host" "$saved" "$2" || true
  fi
  if ! cmp -s "$1" "$2"; then
    differs=yes
    echo "The install changes $2:"
    diff -u -N --label "on the host" --label "$1" "$2" "$1" || true
  fi
}
compare ops/crontab "$CRON"
compare ops/logrotate.conf "$ROTATE"

write_failed() { echo "Cannot write $1. The install is not complete." >&2; exit 74; }
write() {  # file of the repo, file on the host (without it: only the copy in SAVED)
  local saved=$SAVED/${1##*/} new
  # The copy goes first. A run that stops after the host file changed would else leave a
  # file that looks like an edit.
  { mkdir -p "$SAVED" && cp "$1" "$saved.new"; } || write_failed "$saved"
  if [ $# = 2 ]; then
    # A run that is killed leaves this file. cron skips a name with a dot, and logrotate
    # skips this ending (tabooext in its manual).
    new=$2.$$.dpkg-new
    { install -D -m 0644 "$1" "$new" && mv -fT "$new" "$2"; } || { rm -f "$new"; write_failed "$2"; }
  fi
  mv -fT "$saved.new" "$saved" || write_failed "$saved"
}

if [ "$differs" = no ]; then
  # An edit on the host that the repo now holds too is no difference any more.
  [ "$MODE" = --check ] || { write ops/crontab; write ops/logrotate.conf; }
  echo "The jobs on the host are the ones of this checkout."
  exit 0
fi
[ "$MODE" = --check ] && exit 1
if [ "$edited" = yes ] && [ "$MODE" != --replace ]; then
  echo "Nothing is installed. Put the edit into the repo, or run this with --replace to drop it."
  exit 2
fi
# cron ignores a file that others can write, and reads the folder again within a minute.
write ops/crontab "$CRON"
write ops/logrotate.conf "$ROTATE"
echo "Installed."
