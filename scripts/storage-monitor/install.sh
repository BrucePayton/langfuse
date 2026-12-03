#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --project && $# == 2 ]]; then
  project=$2
elif [[ $# == 0 ]]; then
  project=langfuse
else
  echo "Usage: $0 [--project COMPOSE_PROJECT_NAME]" >&2
  exit 2
fi

if [[ ! $project =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
  echo "Invalid Compose project name." >&2
  exit 2
fi
if [[ $(uname -s) != Linux || $EUID != 0 ]]; then
  echo "Run this installer as root on the Linux Docker deployment host." >&2
  exit 1
fi
for tool in systemctl python3 docker du; do
  command -v "$tool" >/dev/null
done
du --version >/dev/null

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
install -d -o root -g root -m 0755 '/usr/local/libexec/langfuse-storage-monitor' '/var/lib/langfuse-storage-monitor'
install -m 0644 'collect.py' '/usr/local/libexec/langfuse-storage-monitor/collect.py'
install -m 0644 'langfuse-storage-monitor.service' 'langfuse-storage-monitor.timer' '/etc/systemd/system/'
config=$(mktemp '/etc/langfuse-storage-monitor.XXXXXX')
trap 'rm -f -- "$config"' EXIT
printf 'COMPOSE_PROJECT_NAME=%s\n' "$project" >"$config"
mv -f -- "$config" '/etc/langfuse-storage-monitor.conf'
systemctl daemon-reload
systemctl enable langfuse-storage-monitor.timer
systemctl restart langfuse-storage-monitor.timer
systemctl --no-block start langfuse-storage-monitor.service
