#!/usr/bin/env bash
#
# End-to-end smoke test with automatic storage + ngrok setup.
#
# Usage:
#   ./scripts/smoke.sh                              # default test video
#   ./scripts/smoke.sh "https://youtube.com/..."    # custom video
#   ./scripts/smoke.sh -O result.json               # save output
#
# Prerequisites:
#   - nix develop shell (provides weed, ngrok, node, npm)
#   - ngrok authenticated (ngrok config add-authtoken <token>)
#   - .env configured with API keys for ElevenLabs, Pyannote, etc.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

source "$SCRIPT_DIR/local-storage.sh"
source "$SCRIPT_DIR/program.sh"

# Source .env early to detect credentials
if [[ -f "$PROJECT_DIR/.env" ]]; then
    set -a; source "$PROJECT_DIR/.env"; set +a
fi

# Ports
CLI_PORT="${CLI_PORT:-9876}"
STORAGE_BUCKET="opencouncil-dev"
STORAGE_DATA_DIR="$PROJECT_DIR/.local-storage/smoke"

# Real Spaces needs an https:// endpoint. Any other value, or none, gets the local storage.
USE_REAL_SPACES=false
if [[ "${DO_SPACES_ENDPOINT:-}" == https://* ]]; then
    USE_REAL_SPACES=true
fi

cleanup() {
    # Nothing must end the cleanup early: a second signal (Ctrl+C arrives from the terminal
    # and from npm), or an echo that fails because the terminal is closed.
    trap '' HUP INT TERM PIPE
    set +e
    program_stop
    echo ""
    if [[ -n "${NGROK_PID:-}" ]]; then
        echo "Stopping ngrok (pid $NGROK_PID)..."
        kill "$NGROK_PID" 2>/dev/null || true
        wait "$NGROK_PID" 2>/dev/null || true
    fi
    storage_stop
}
trap cleanup EXIT

# ── Check prerequisites ──────────────────────────────────────────────────────

for cmd in ngrok node npm; do
    if ! command -v "$cmd" &>/dev/null; then
        echo "Error: $cmd is not installed. Run 'nix develop' first."
        exit 1
    fi
done

# ── Start the storage server (only when not using real DO Spaces) ────────────

if [[ "$USE_REAL_SPACES" == "true" ]]; then
    echo "Using real DigitalOcean Spaces (no local storage)"
else
    rm -rf "${PROJECT_DIR:?}/.local-storage/smoke"
    storage_start "$STORAGE_DATA_DIR" "${STORAGE_PORT:-9150}" opencouncil-dev opencouncil-dev STORAGE_PORT
    storage_bucket "$STORAGE_BUCKET"
fi

# ── Start ngrok ──────────────────────────────────────────────────────────────

NGROK_LOG=$(mktemp)
echo ""
echo "Starting ngrok tunnel on port $CLI_PORT..."
ngrok http "$CLI_PORT" --log="$NGROK_LOG" --log-level=info >/dev/null 2>&1 &
NGROK_PID=$!

echo "Waiting for ngrok tunnel..."
NGROK_URL=""
for i in $(seq 1 30); do
    if ! kill -0 "$NGROK_PID" 2>/dev/null; then
        echo "Error: ngrok exited unexpectedly. Log output:"
        cat "$NGROK_LOG"
        rm -f "$NGROK_LOG"
        exit 1
    fi

    NGROK_URL=$(curl -s http://localhost:4040/api/tunnels 2>/dev/null \
        | grep -o '"public_url":"https://[^"]*"' \
        | head -1 \
        | cut -d'"' -f4) || true
    if [[ -n "$NGROK_URL" ]]; then
        break
    fi

    # Fallback: parse from ngrok log
    NGROK_URL=$(grep -o 'url=https://[^ ]*' "$NGROK_LOG" 2>/dev/null \
        | head -1 \
        | cut -d= -f2) || true
    if [[ -n "$NGROK_URL" ]]; then
        break
    fi

    sleep 0.5
done

rm -f "$NGROK_LOG"

if [[ -z "$NGROK_URL" ]]; then
    echo "Error: Could not get ngrok public URL after 15s."
    echo "Try running 'ngrok http $CLI_PORT' manually to diagnose."
    exit 1
fi

echo "Tunnel established: $NGROK_URL"

# ── Prepare isolated data directory for this smoke run ───────────────────────

SMOKE_DATA_DIR="${PROJECT_DIR}/data/smoke-test"
rm -rf "$SMOKE_DATA_DIR"
mkdir -p "$SMOKE_DATA_DIR"
echo "Using clean data directory: data/smoke-test/"

# ── Run smoke test ───────────────────────────────────────────────────────────

echo ""
cd "$PROJECT_DIR"

if [[ "$USE_REAL_SPACES" == "true" ]]; then
    # Let DO_SPACES_* come from .env
    PUBLIC_URL="$NGROK_URL" \
    CLI_PORT="$CLI_PORT" \
    DATA_DIR="$SMOKE_DATA_DIR" \
        program_run npm run smoke -- "$@"
else
    PUBLIC_URL="$NGROK_URL" \
    CLI_PORT="$CLI_PORT" \
    DATA_DIR="$SMOKE_DATA_DIR" \
    DO_SPACES_ENDPOINT="$STORAGE_ENDPOINT" \
    DO_SPACES_KEY=opencouncil-dev \
    DO_SPACES_SECRET=opencouncil-dev \
    DO_SPACES_BUCKET="$STORAGE_BUCKET" \
        program_run npm run smoke -- "$@"
fi
