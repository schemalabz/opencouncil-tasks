#!/usr/bin/env bash
#
# A local S3 server (SeaweedFS) for the scripts of this folder. Source it:
#
#   source "$SCRIPT_DIR/local-storage.sh"
#   # Sets STORAGE_PID and STORAGE_ENDPOINT. <port-variable> is for the error when a port is in use.
#   storage_start <data-dir> <port> <access-key> <secret-key> [<port-variable>]
#   storage_bucket <name>
#   storage_shell <command> [<seconds>]                         # an admin command of `weed shell`
#   storage_stop
#   storage_pid <data-dir>                                      # prints the process id of its live server
#
# It listens on 127.0.0.1, on <port> to <port>+3 and <port>+10 to <port>+13.
# The PR previews run the same program (github:schemalabz/pr-previews).

storage_use_port() {
    STORAGE_PORT="$1"
    STORAGE_ENDPOINT="http://localhost:$STORAGE_PORT"
}

storage_shell() {
    local status=0
    printf '%s\n' "$1" | timeout --foreground -k 1 "${2:-10}" weed shell \
        -master="127.0.0.1:$((STORAGE_PORT + 1)).$((STORAGE_PORT + 11))" \
        -filer="127.0.0.1:$((STORAGE_PORT + 3)).$((STORAGE_PORT + 13))" || status=$?
    if ((status == 124 || status == 137)); then
        echo "Error: the storage server did not answer '${1%% *}' in ${2:-10}s." >&2
    fi
    return "$status"
}

storage_port_in_use() {
    local host status
    # `localhost` in STORAGE_ENDPOINT can mean either address.
    for host in 127.0.0.1 ::1; do
        status=0
        timeout --foreground 2 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$host" "$1" 2>/dev/null || status=$?
        # 124: a program holds the port, but does not accept the connection.
        if ((status == 0 || status == 124)); then
            return 0
        fi
    done
    return 1
}

storage_pid() {
    local pid
    pid="$(cat "$1/storage.pid" 2>/dev/null)" || return 1
    # After a crash or a reboot, a different program can have this id.
    [[ "$(ps -ww -p "$pid" -o args= 2>/dev/null)" == *" -s3.port="* ]] || return 1
    echo "$pid"
}

# Waits until the server with the process id STORAGE_PID answers.
storage_wait() {
    local deadline=$((SECONDS + 60)) left
    while left=$((deadline - SECONDS)) && ((left > 0)); do
        if ! kill -0 "$STORAGE_PID" 2>/dev/null; then
            echo "Error: the storage server exited; see $1/storage.log" >&2
            return 1
        fi
        if curl --noproxy '*' -s -o /dev/null -m "$((left < 2 ? left : 2))" "http://127.0.0.1:$STORAGE_PORT/" &&
            left=$((deadline - SECONDS)) && ((left > 0)) &&
            storage_shell s3.bucket.list "$((left < 5 ? left : 5))" >/dev/null 2>&1 &&
            kill -0 "$STORAGE_PID" 2>/dev/null; then
            return 0
        fi
        sleep 0.5
    done
    echo "Error: the storage server did not become ready in 60s; see $1/storage.log" >&2
    return 1
}

storage_start() {
    local data_dir="$1" key="$3" secret="$4" port_variable="${5:-}" cmd offset pid
    STORAGE_PID=""
    storage_use_port "$2"
    for cmd in weed curl timeout; do
        if ! command -v "$cmd" &>/dev/null; then
            echo "Error: $cmd is not installed. Run 'nix develop' first." >&2
            return 1
        fi
    done
    for offset in 0 1 2 3 10 11 12 13; do
        if storage_port_in_use "$((STORAGE_PORT + offset))"; then
            echo "Error: port $((STORAGE_PORT + offset)) is in use. The storage server needs the ports $STORAGE_PORT to $((STORAGE_PORT + 3)) and $((STORAGE_PORT + 10)) to $((STORAGE_PORT + 13))." >&2
            if [[ -n "$port_variable" ]]; then
                echo "Stop the program that uses it, or set $port_variable to a different first port." >&2
            fi
            return 1
        fi
    done
    if pid="$(storage_pid "$data_dir")"; then
        echo "Error: a storage server (pid $pid) already uses the files in $data_dir." >&2
        return 1
    fi

    mkdir -p "$data_dir/files"
    # By default a bucket reserves several volumes, and a later bucket finds no space.
    printf '[master.volume_growth]\ncopy_1 = 1\n' >"$data_dir/master.toml"
    (
        cd "$data_dir" || exit 1
        # The process records its own id before it becomes the server. The caller can end
        # at any moment, and storage_pid must still find the server.
        AWS_ACCESS_KEY_ID="$key" AWS_SECRET_ACCESS_KEY="$secret" \
            exec sh -c 'echo "$$" >storage.pid && exec "$@"' sh nohup weed server \
            -dir=files -ip=127.0.0.1 -ip.bind=127.0.0.1 \
            -s3 -s3.port="$STORAGE_PORT" -s3.port.grpc="$((STORAGE_PORT + 10))" \
            -s3.port.iceberg=0 -s3.port.lance=0 \
            -master.port="$((STORAGE_PORT + 1))" -master.port.grpc="$((STORAGE_PORT + 11))" \
            -volume.port="$((STORAGE_PORT + 2))" -volume.port.grpc="$((STORAGE_PORT + 12))" \
            -filer.port="$((STORAGE_PORT + 3))" -filer.port.grpc="$((STORAGE_PORT + 13))" \
            -master.volumeSizeLimitMB=1024 -volume.max=1000 -volume.preStopSeconds=1 \
            -master.telemetry=false
    ) >"$data_dir/storage.log" 2>&1 &
    STORAGE_PID=$!

    # A start on files from before takes up to 20 seconds.
    if ! storage_wait "$data_dir"; then
        storage_stop
        return 1
    fi
    echo "Storage is ready on $STORAGE_ENDPOINT (pid $STORAGE_PID)."
}

storage_bucket() {
    if ! storage_shell s3.bucket.list | grep -q "^  $1[[:space:]]"; then
        storage_shell "s3.bucket.create -name $1" >/dev/null
    fi
    echo "Bucket '$1' is ready."
}

storage_stop() {
    local signal deadline
    if [[ -n "${STORAGE_PID:-}" ]] && kill -0 "$STORAGE_PID" 2>/dev/null; then
        echo "Stopping the storage server (pid $STORAGE_PID)..."
        # A normal end takes up to 20 seconds.
        for signal in TERM KILL; do
            kill -s "$signal" "$STORAGE_PID" || break
            deadline=$((SECONDS + 30))
            while ((SECONDS < deadline)) && kill -0 "$STORAGE_PID"; do
                sleep 0.25
            done
        done 2>/dev/null
        wait "$STORAGE_PID" 2>/dev/null || true
    fi
    STORAGE_PID=""
}
