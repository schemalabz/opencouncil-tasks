#!/usr/bin/env bash
#
# Local MinIO backing the eval archive (s3://opencouncil-eval-archive).
#
# Usage:
#   scripts/archive-minio.sh start   # start in the background, create the bucket
#   scripts/archive-minio.sh stop
#   eval "$(scripts/archive-minio.sh env)"
#
# A rehearsal of the shared setup (docs/evals.md#setting-up), offline: production's and
# the team's buckets under their real names, and an engineer key that can read the
# first and read and write the second.
#   scripts/archive-minio.sh shared            # start, create both buckets and the engineer user
#   eval "$(scripts/archive-minio.sh env-shared)"
#
# Prerequisites: nix develop shell (provides minio, mc)
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

DATA_DIR="$PROJECT_DIR/.minio-eval"
PID_FILE="$DATA_DIR/minio.pid"
API_PORT=9200
CONSOLE_PORT=9201
ROOT_USER=evalarchive
ROOT_PASSWORD=evalarchive-secret
BUCKET=opencouncil-eval-archive
ENDPOINT="http://127.0.0.1:$API_PORT"
PROD_BUCKET=opencouncil-tasks-archive
TEAM_BUCKET=opencouncil-tasks-eval
ENGINEER_USER=engineer
ENGINEER_SECRET=engineer-secret

is_running() {
    [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

healthy() {
    curl -sf "$ENDPOINT/minio/health/live" >/dev/null 2>&1
}

start() {
    for cmd in minio mc; do
        if ! command -v "$cmd" &>/dev/null; then
            echo "Error: $cmd is not installed. Run 'nix develop' first." >&2
            exit 1
        fi
    done

    if is_running; then
        echo "MinIO already running (pid $(cat "$PID_FILE"))."
    else
        # The pid file lives inside the data dir, so MinIO's own data goes in a subdirectory.
        mkdir -p "$DATA_DIR/data"
        MINIO_ROOT_USER="$ROOT_USER" MINIO_ROOT_PASSWORD="$ROOT_PASSWORD" \
            nohup minio server "$DATA_DIR/data" \
            --address "127.0.0.1:$API_PORT" \
            --console-address "127.0.0.1:$CONSOLE_PORT" \
            --quiet >"$DATA_DIR/minio.log" 2>&1 &
        echo $! >"$PID_FILE"
        echo "Started MinIO (pid $!) on $ENDPOINT (console: http://127.0.0.1:$CONSOLE_PORT)."
    fi

    for _ in $(seq 1 40); do
        healthy && break
        if ! is_running; then
            echo "Error: MinIO exited unexpectedly; see $DATA_DIR/minio.log" >&2
            exit 1
        fi
        sleep 0.25
    done
    if ! healthy; then
        echo "Error: MinIO did not become healthy after 10s." >&2
        exit 1
    fi

    mc alias set evalarchive "$ENDPOINT" "$ROOT_USER" "$ROOT_PASSWORD" >/dev/null
    mc mb --ignore-existing "evalarchive/$BUCKET" >/dev/null
    mc anonymous set none "evalarchive/$BUCKET" >/dev/null
    echo "Bucket '$BUCKET' ready (private)."
}

shared() {
    start
    mc mb --ignore-existing "evalarchive/$PROD_BUCKET" "evalarchive/$TEAM_BUCKET" >/dev/null
    mc anonymous set none "evalarchive/$PROD_BUCKET" >/dev/null
    mc anonymous set none "evalarchive/$TEAM_BUCKET" >/dev/null
    local policy="$DATA_DIR/shared-engineer.json"
    cat >"$policy" <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:GetObject", "s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::$PROD_BUCKET", "arn:aws:s3:::$PROD_BUCKET/*"] },
    { "Effect": "Allow", "Action": ["s3:*"],
      "Resource": ["arn:aws:s3:::$TEAM_BUCKET", "arn:aws:s3:::$TEAM_BUCKET/*"] }
  ]
}
JSON
    mc admin user add evalarchive "$ENGINEER_USER" "$ENGINEER_SECRET" >/dev/null
    mc admin policy create evalarchive shared-engineer "$policy" >/dev/null
    mc admin policy attach evalarchive shared-engineer --user "$ENGINEER_USER" >/dev/null 2>&1 || true
    echo "Buckets '$PROD_BUCKET' (engineer: read) and '$TEAM_BUCKET' (engineer: read/write) ready."
}

stop() {
    if is_running; then
        local pid
        pid="$(cat "$PID_FILE")"
        kill "$pid"
        for _ in $(seq 1 40); do
            kill -0 "$pid" 2>/dev/null || break
            sleep 0.25
        done
        echo "Stopped MinIO (pid $pid)."
    else
        echo "MinIO is not running."
    fi
    rm -f "$PID_FILE"
}

case "${1:-}" in
    start) start ;;
    shared) shared ;;
    stop) stop ;;
    env)
        echo "export ARCHIVE_URL=s3://$BUCKET ARCHIVE_S3_ENDPOINT=$ENDPOINT ARCHIVE_S3_KEY=$ROOT_USER ARCHIVE_S3_SECRET=$ROOT_PASSWORD"
        ;;
    env-shared)
        echo "export ARCHIVE_READ_URLS=s3://$TEAM_BUCKET,s3://$PROD_BUCKET ARCHIVE_PUBLISH_URL=s3://$TEAM_BUCKET ARCHIVE_S3_ENDPOINT=$ENDPOINT ARCHIVE_S3_KEY=$ENGINEER_USER ARCHIVE_S3_SECRET=$ENGINEER_SECRET"
        ;;
    *)
        echo "Usage: $0 start|stop|env|shared|env-shared" >&2
        exit 1
        ;;
esac
