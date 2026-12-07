#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

# Keep the application channel independent of old version pins in .env.
export ACR_LANGFUSE_TAG=latest-amd64
export ACR_LANGFUSE_WEB_TAG="$ACR_LANGFUSE_TAG"
export ACR_IMAGE_PLATFORM=linux/amd64

compose=(docker compose --env-file .env -f docker-compose.yml -f docker-compose.acr.yml)
"${compose[@]}" config --images
# Finish pulling all three images before Compose changes any running containers.
"${compose[@]}" pull --policy always langfuse-web langfuse-worker langfuse-ai-gateway
"${compose[@]}" pull --policy missing clickhouse minio redis postgres
"${compose[@]}" up -d --pull never --no-build --wait --wait-timeout 600
curl -fsS http://127.0.0.1:3000/langfuse/api/public/health

if [[ $(uname -s) == Linux && -d /run/systemd/system ]]; then
  project=$("${compose[@]}" config --format json |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["name"])')
  monitor=(./scripts/storage-monitor/install.sh --project "$project" --env-file "$(pwd)/.env")
  if [[ $EUID != 0 ]]; then
    monitor=(sudo -- "${monitor[@]}")
  fi
  "${monitor[@]}"
else
  printf '\nStorage monitor setup skipped: the deployment host does not run systemd.\n' >&2
fi
