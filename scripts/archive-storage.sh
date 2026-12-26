#!/usr/bin/env bash
#
# Local storage server backing the eval archive (s3://opencouncil-eval-archive).
#
# Usage:
#   scripts/archive-storage.sh start   # start in the background, create the bucket
#   scripts/archive-storage.sh stop
#   eval "$(scripts/archive-storage.sh env)"
#
# A rehearsal of the shared setup (docs/evals.md#setting-up), offline: production's and
# the team's buckets under their real names, and an engineer key that can read the
# first and read and write the second.
#   scripts/archive-storage.sh shared            # start, create both buckets and the engineer user
#   eval "$(scripts/archive-storage.sh env-shared)"
#
# Prerequisites: nix develop shell (provides weed)
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$SCRIPT_DIR/local-storage.sh"

DATA_DIR="$PROJECT_DIR/.local-storage/archive"
PID_FILE="$DATA_DIR/storage.pid"
ROOT_USER=evalarchive
ROOT_PASSWORD=evalarchive-secret
BUCKET=opencouncil-eval-archive
PROD_BUCKET=opencouncil-tasks-archive
TEAM_BUCKET=opencouncil-tasks-eval
ENGINEER_USER=engineer
ENGINEER_SECRET=engineer-secret
storage_use_port 9250

is_running() {
    [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

start() {
    if is_running; then
        echo "Storage already running (pid $(cat "$PID_FILE"))."
    else
        storage_start "$DATA_DIR" "$STORAGE_PORT" "$ROOT_USER" "$ROOT_PASSWORD"
        echo "$STORAGE_PID" >"$PID_FILE"
    fi
    storage_bucket "$BUCKET"
}

grant_engineer() {
    storage_shell "s3.configure -user=$ENGINEER_USER -access_key=$ENGINEER_USER -secret_key=$ENGINEER_SECRET -buckets=$1 -actions=$2 -apply" >/dev/null
}

shared() {
    start
    storage_bucket "$PROD_BUCKET"
    storage_bucket "$TEAM_BUCKET"
    grant_engineer "$PROD_BUCKET" Read,List
    grant_engineer "$TEAM_BUCKET" Read,List,Write
    echo "Buckets '$PROD_BUCKET' (engineer: read) and '$TEAM_BUCKET' (engineer: read/write) ready."
}

stop() {
    if is_running; then
        STORAGE_PID="$(cat "$PID_FILE")"
        storage_stop
        # Not a child of this shell, so storage_stop does not wait for its end.
        for _ in $(seq 1 120); do
            is_running || break
            sleep 0.25
        done
    else
        echo "Storage is not running."
    fi
    rm -f "$PID_FILE"
}

case "${1:-}" in
    start) start ;;
    shared) shared ;;
    stop) stop ;;
    env)
        echo "export ARCHIVE_URL=s3://$BUCKET ARCHIVE_S3_ENDPOINT=$STORAGE_ENDPOINT ARCHIVE_S3_KEY=$ROOT_USER ARCHIVE_S3_SECRET=$ROOT_PASSWORD"
        ;;
    env-shared)
        echo "export ARCHIVE_READ_URLS=s3://$TEAM_BUCKET,s3://$PROD_BUCKET ARCHIVE_PUBLISH_URL=s3://$TEAM_BUCKET ARCHIVE_S3_ENDPOINT=$STORAGE_ENDPOINT ARCHIVE_S3_KEY=$ENGINEER_USER ARCHIVE_S3_SECRET=$ENGINEER_SECRET"
        ;;
    *)
        echo "Usage: $0 start|stop|env|shared|env-shared" >&2
        exit 1
        ;;
esac
