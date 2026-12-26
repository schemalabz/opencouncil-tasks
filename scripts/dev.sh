#!/usr/bin/env bash
#
# Local development script — starts a storage server + the app with hot reload.
#
# Usage:
#   npm run dev                    # starts the storage server + nodemon
#   npm run dev -- --real-spaces   # no local storage, use DO Spaces from .env
#
# Prerequisites:
#   - nix develop shell (provides weed, node, npm)
#   - .env configured with API keys
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Source .env for existing config (line-by-line to handle values with special chars)
if [[ -f "$PROJECT_DIR/.env" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
        # Skip comments and blank lines
        [[ -z "$line" || "$line" == \#* ]] && continue
        export "$line" 2>/dev/null || true
    done < "$PROJECT_DIR/.env"
fi

source "$SCRIPT_DIR/local-storage.sh"
source "$SCRIPT_DIR/program.sh"

STORAGE_BUCKET="opencouncil-dev"
APP_PORT="${PORT:-3005}"

# Parse flags
USE_REAL_SPACES=false
for arg in "$@"; do
    if [[ "$arg" == "--real-spaces" ]]; then
        USE_REAL_SPACES=true
    fi
done

cleanup() {
    # Nothing must end the cleanup early: a second signal (Ctrl+C arrives from the terminal
    # and from npm), or an echo that fails because the terminal is closed.
    trap '' HUP INT TERM PIPE
    set +e
    program_stop
    echo ""
    storage_stop
}
trap cleanup EXIT

start_app() {
    cd "$PROJECT_DIR"
    mkdir -p logs
    program_run npx nodemon --watch .env --watch src --exec "tsx" src/server.ts
}

if [[ "$USE_REAL_SPACES" == "true" ]]; then
    echo "Using real DigitalOcean Spaces (no local storage)"
    start_app
    exit
fi

# ── Start the storage server ─────────────────────────────────────────────────

storage_start "$PROJECT_DIR/.local-storage/dev" "${STORAGE_PORT:-9100}" opencouncil-dev opencouncil-dev STORAGE_PORT
storage_bucket "$STORAGE_BUCKET"

# ── Start app with storage env overrides ─────────────────────────────────────

echo ""
echo "Starting dev server (http://localhost:$APP_PORT)..."
echo ""

cd "$PROJECT_DIR"
NODE_ENV=development \
DO_SPACES_ENDPOINT="$STORAGE_ENDPOINT" \
DO_SPACES_KEY=opencouncil-dev \
DO_SPACES_SECRET=opencouncil-dev \
DO_SPACES_BUCKET="$STORAGE_BUCKET" \
PORT="$APP_PORT" \
    start_app
