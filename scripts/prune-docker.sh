#!/usr/bin/env bash
#
# prune-docker.sh [<age>] - Remove the Docker data that nothing uses and that is older than <age> (default 168h)
#
# It keeps every image of the app (the label is in the Dockerfile): scripts/deploy.sh removes
# the old ones itself, and /rollback needs the earlier one. It never removes a volume.
set -euo pipefail

OLD=(--filter "until=${1:-168h}")
# Containers, networks, and images without a tag, also those of the app.
docker system prune -f "${OLD[@]}"
docker image prune -af "${OLD[@]}" --filter 'label!=gr.opencouncil.tasks.app'
docker builder prune -af "${OLD[@]}"
