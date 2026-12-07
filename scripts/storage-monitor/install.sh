#!/usr/bin/env bash
set -euo pipefail

project=langfuse
env_file=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      [[ $# -ge 2 ]] || { echo "Missing value for --project" >&2; exit 2; }
      project=$2
      shift 2
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "Missing value for --env-file" >&2; exit 2; }
      env_file=$2
      shift 2
      ;;
    *)
      echo "Usage: $0 [--project COMPOSE_PROJECT_NAME] [--env-file PATH]" >&2
      exit 2
      ;;
  esac
done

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
chmod 0600 "$config"
python3 - "$project" "$env_file" >"$config" <<'PY'
import pathlib
import sys

ALLOWED = {
    "LANGFUSE_STORAGE_WARN_PERCENT",
    "LANGFUSE_STORAGE_CRITICAL_PERCENT",
    "LANGFUSE_STORAGE_ALERT_WEBHOOK_URL",
    "LANGFUSE_STORAGE_ALERT_COOLDOWN_SECONDS",
}
project, env_path = sys.argv[1], sys.argv[2]
values = {}
if env_path and pathlib.Path(env_path).is_file():
    for raw_line in pathlib.Path(env_path).read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        if key not in ALLOWED:
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if any(ch in val for ch in ("\r", "\n", "\x00")):
            continue
        if val:
            values[key] = val

print(f"COMPOSE_PROJECT_NAME={project}")
for key in sorted(values):
    escaped = values[key].replace("\\", "\\\\").replace('"', '\\"')
    print(f'{key}="{escaped}"')
PY
mv -f -- "$config" '/etc/langfuse-storage-monitor.conf'
chmod 0600 '/etc/langfuse-storage-monitor.conf'
systemctl daemon-reload
systemctl enable langfuse-storage-monitor.timer
systemctl restart langfuse-storage-monitor.timer
systemctl --no-block start langfuse-storage-monitor.service
