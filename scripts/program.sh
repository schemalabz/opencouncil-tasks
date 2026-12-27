#!/usr/bin/env bash
#
# Runs the main program of a script that has an exit trap. Source it:
#
#   source "$SCRIPT_DIR/program.sh"
#   program_run <command> [<argument>...]   # as in the foreground: same input, same exit code
#   program_stop                            # for the exit trap: ends the program and its children
#
# When a signal ends a script, bash runs the exit trap at once and does not pass the
# signal to the program in the foreground. The trap needs the process id to stop it.

program_run() {
    # Without `<&0`, bash gives a program in the background an empty input.
    "$@" <&0 &
    PROGRAM_PID=$!
    wait "$PROGRAM_PID"
}

# Prints the process id $1 and those of all its descendants.
program_tree() {
    ps -A -o pid= -o ppid= | awk -v root="$1" '
        { parent[$1] = $2 }
        END {
            tree[root] = 1
            do {
                found = 0
                for (pid in parent) {
                    if (!(pid in tree) && (parent[pid] in tree)) { tree[pid] = 1; found = 1 }
                }
            } while (found)
            for (pid in tree) print pid
        }'
}

program_stop() {
    local pids signal deadline
    if [[ -n "${PROGRAM_PID:-}" ]] && kill -0 "$PROGRAM_PID" 2>/dev/null; then
        # The signal goes to each process: a shell between them, as in an npm script, ends
        # on it and leaves its child running.
        pids="$(program_tree "$PROGRAM_PID")" || pids="$PROGRAM_PID"
        for signal in TERM KILL; do
            # `kill` succeeds when one of the processes exists.
            kill -s "$signal" $pids || break
            deadline=$((SECONDS + 10))
            while ((SECONDS < deadline)) && kill -0 $pids; do
                sleep 0.1
            done
        done 2>/dev/null
        wait "$PROGRAM_PID" 2>/dev/null || true
    fi
    PROGRAM_PID=""
}
