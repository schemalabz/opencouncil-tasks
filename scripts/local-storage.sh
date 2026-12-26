#!/usr/bin/env bash
#
# A local S3 server (SeaweedFS) for the scripts of this folder. Source it:
#
#   source "$SCRIPT_DIR/local-storage.sh"
#   storage_start <data-dir> <port> <access-key> <secret-key>   # sets STORAGE_PID and STORAGE_ENDPOINT
#   storage_bucket <name>
#   storage_shell <command>                                     # an admin command of `weed shell`
#   storage_stop
#
# It listens on 127.0.0.1, on <port> to <port>+3 and <port>+10 to <port>+13.
# The PR previews run the same program (github:schemalabz/pr-previews).

storage_use_port() {
    STORAGE_PORT="$1"
    STORAGE_ENDPOINT="http://localhost:$STORAGE_PORT"
}

storage_shell() {
    printf '%s\n' "$1" | weed shell \
        -master="127.0.0.1:$((STORAGE_PORT + 1)).$((STORAGE_PORT + 11))" \
        -filer="127.0.0.1:$((STORAGE_PORT + 3)).$((STORAGE_PORT + 13))"
}

storage_start() {
    local data_dir="$1" key="$3" secret="$4"
    storage_use_port "$2"
    if ! command -v weed &>/dev/null; then
        echo "Error: weed (SeaweedFS) is not installed. Run 'nix develop' first." >&2
        return 1
    fi

    mkdir -p "$data_dir/files"
    # By default a bucket reserves several volumes, and a later bucket finds no space.
    printf '[master.volume_growth]\ncopy_1 = 1\n' >"$data_dir/master.toml"
    (
        cd "$data_dir"
        AWS_ACCESS_KEY_ID="$key" AWS_SECRET_ACCESS_KEY="$secret" exec nohup weed server \
            -dir=files -ip=127.0.0.1 -ip.bind=127.0.0.1 \
            -s3 -s3.port="$STORAGE_PORT" -s3.port.grpc="$((STORAGE_PORT + 10))" \
            -s3.port.iceberg=0 -s3.port.lance=0 \
            -master.port="$((STORAGE_PORT + 1))" -master.port.grpc="$((STORAGE_PORT + 11))" \
            -volume.port="$((STORAGE_PORT + 2))" -volume.port.grpc="$((STORAGE_PORT + 12))" \
            -filer.port="$((STORAGE_PORT + 3))" -filer.port.grpc="$((STORAGE_PORT + 13))" \
            -master.volumeSizeLimitMB=1024 -volume.max=1000 -volume.preStopSeconds=1
    ) >"$data_dir/storage.log" 2>&1 &
    STORAGE_PID=$!

    # A start on files from before takes up to 20 seconds.
    for _ in $(seq 1 120); do
        if storage_shell s3.bucket.list >/dev/null 2>&1; then
            echo "Storage is ready on $STORAGE_ENDPOINT (pid $STORAGE_PID)."
            return 0
        fi
        if ! kill -0 "$STORAGE_PID" 2>/dev/null; then
            echo "Error: the storage server exited; see $data_dir/storage.log" >&2
            return 1
        fi
        sleep 0.5
    done
    echo "Error: the storage server did not become ready in 60s; see $data_dir/storage.log" >&2
    return 1
}

storage_bucket() {
    if ! storage_shell s3.bucket.list | grep -q "^  $1[[:space:]]"; then
        storage_shell "s3.bucket.create -name $1" >/dev/null
    fi
    echo "Bucket '$1' is ready."
}

storage_stop() {
    if [[ -n "${STORAGE_PID:-}" ]]; then
        echo "Stopping the storage server (pid $STORAGE_PID)..."
        kill "$STORAGE_PID" 2>/dev/null || true
        wait "$STORAGE_PID" 2>/dev/null || true
    fi
}
