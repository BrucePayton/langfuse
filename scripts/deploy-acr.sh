#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

usage() {
  cat <<'EOF'
Usage: ./scripts/deploy-acr.sh [options]

Deploy the Langfuse application images published to ACR and verify both the web
and worker health endpoints. The image tag is resolved from --tag, then
ACR_LANGFUSE_TAG in the environment, then ACR_LANGFUSE_TAG in the env file, then
the latest-amd64 alias.

Options:
  --tag <tag>       Application image tag to deploy, e.g. 4-abc123456-amd64
  --backup          Back up Postgres, ClickHouse, and MinIO data before deploying
  --env-file <path> Compose env file (default: .env)
  -h, --help        Show this help message

Examples:
  ./scripts/deploy-acr.sh --tag 4-abc123456-amd64
  ./scripts/deploy-acr.sh --backup --tag 4-abc123456-amd64
EOF
}

TAG=""
DO_BACKUP=false
ENV_FILE=".env"

while [ $# -gt 0 ]; do
  case "$1" in
    --tag)
      if [ $# -lt 2 ]; then
        echo "ERROR: --tag requires a value." >&2
        exit 1
      fi
      TAG="$2"
      shift 2
      ;;
    --backup)
      DO_BACKUP=true
      shift
      ;;
    --env-file)
      if [ $# -lt 2 ]; then
        echo "ERROR: --env-file requires a value." >&2
        exit 1
      fi
      ENV_FILE="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: ${ENV_FILE} not found. Copy .env.prod.example to ${ENV_FILE} and fill in the ACR and runtime settings." >&2
  exit 1
fi
ENV_FILE_ABS="$(cd -- "$(dirname -- "$ENV_FILE")" && pwd)/$(basename -- "$ENV_FILE")"

# Reads a variable from the environment first, then from the env file. Handles
# the quoted values and inline comments that Compose env files commonly use.
env_value() {
  local name="$1" value line
  if [ -n "${!name:-}" ]; then
    printf '%s' "${!name}"
    return 0
  fi
  line="$(grep -E "^[[:space:]]*${name}=" "$ENV_FILE" 2>/dev/null | tail -n 1 || true)"
  if [ -z "$line" ]; then
    return 0
  fi
  value="${line#*=}"
  case "$value" in
    \"*)
      value="${value#\"}"
      value="${value%%\"*}"
      ;;
    \'*)
      value="${value#\'}"
      value="${value%%\'*}"
      ;;
    *)
      value="${value%%[[:space:]]#*}"
      while [ "${value% }" != "$value" ]; do
        value="${value% }"
      done
      ;;
  esac
  printf '%s' "$value"
}

preflight_failed=false

preflight_error() {
  echo "ERROR: $*" >&2
  preflight_failed=true
}

preflight_warn() {
  echo "WARNING: $*" >&2
}

echo "==> Running preflight checks (${ENV_FILE})"

for cmd in docker curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    preflight_error "${cmd} is required but not installed."
  fi
done
if ! docker compose version >/dev/null 2>&1; then
  preflight_error "the docker compose v2 plugin is required (docker compose version)."
fi

mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || true)"
case "$mode" in
  "" | 400 | 600) ;;
  *)
    preflight_warn "${ENV_FILE} is readable by other users (mode ${mode}). Run: chmod 600 ${ENV_FILE}"
    ;;
esac

if [ -z "$(env_value ACR_IMAGE_ROOT)" ]; then
  preflight_error "ACR_IMAGE_ROOT is not set. Example: ACR_IMAGE_ROOT=registry.cn-hangzhou.aliyuncs.com/your-namespace"
fi
for name in ACR_CLICKHOUSE_TAG ACR_MINIO_TAG ACR_REDIS_TAG ACR_POSTGRES_TAG; do
  if [ -z "$(env_value "$name")" ]; then
    preflight_error "${name} is not set. Pin the base service image version in ${ENV_FILE}."
  fi
done

require_secret() {
  local name="$1" placeholders="$2" hint="$3" value placeholder
  local IFS=','
  value="$(env_value "$name")"
  if [ -z "$value" ]; then
    preflight_error "${name} is not set. ${hint}"
    return
  fi
  for placeholder in $placeholders; do
    if [ "$value" = "$placeholder" ]; then
      preflight_error "${name} still uses the ${placeholder} placeholder. ${hint}"
      return
    fi
  done
}

require_secret SALT "mysalt,salt" "Generate one with: openssl rand -hex 32"
require_secret NEXTAUTH_SECRET "mysecret,secret" "Generate one with: openssl rand -hex 32"
require_secret POSTGRES_PASSWORD "postgres" "Set a unique password and update DATABASE_URL to match."
require_secret CLICKHOUSE_PASSWORD "clickhouse" "Set a unique password."
require_secret REDIS_AUTH "myredissecret" "Set a unique password."
require_secret MINIO_ROOT_PASSWORD "miniosecret" "Set a unique password and update the LANGFUSE_S3_* secret keys."

encryption_key="$(env_value ENCRYPTION_KEY)"
if [ -z "$encryption_key" ]; then
  preflight_error "ENCRYPTION_KEY is not set. Generate one with: openssl rand -hex 32"
elif [ "${encryption_key//0/}" = "" ]; then
  preflight_error "ENCRYPTION_KEY is the all-zero placeholder. Generate a real key with: openssl rand -hex 32"
else
  case "$encryption_key" in
    *[!0-9a-fA-F]*)
      preflight_warn "ENCRYPTION_KEY must be 64 hex characters (generate with: openssl rand -hex 32)."
      ;;
  esac
  if [ "${#encryption_key}" -ne 64 ]; then
    preflight_warn "ENCRYPTION_KEY is ${#encryption_key} characters long; it must be 64."
  fi
fi

nextauth_url="$(env_value NEXTAUTH_URL)"
if [ -z "$nextauth_url" ]; then
  preflight_warn "NEXTAUTH_URL is not set; Compose falls back to http://localhost:3000, which breaks external login and email links."
else
  case "$nextauth_url" in
    */)
      preflight_error "NEXTAUTH_URL must not end with a slash: ${nextauth_url}"
      ;;
  esac
fi

email_from="$(env_value EMAIL_FROM_ADDRESS)"
smtp_url="$(env_value SMTP_CONNECTION_URL)"
if [ -z "$email_from" ] || [ -z "$smtp_url" ]; then
  missing=""
  if [ -z "$email_from" ]; then
    missing="EMAIL_FROM_ADDRESS"
  fi
  if [ -z "$smtp_url" ]; then
    missing="${missing:+${missing}, }SMTP_CONNECTION_URL"
  fi
  preflight_warn "Email is not fully configured (${missing} missing); email verification, invites, and password resets stay disabled."
fi

postgres_password="$(env_value POSTGRES_PASSWORD)"
if [ "$postgres_password" != "postgres" ]; then
  database_url="$(env_value DATABASE_URL)"
  if [ -z "$database_url" ]; then
    preflight_warn "DATABASE_URL is not set, so Compose falls back to postgres:postgres while POSTGRES_PASSWORD is custom. Set DATABASE_URL to match."
  else
    case "$database_url" in
      *"://postgres:postgres@"*)
        preflight_warn "DATABASE_URL still uses the postgres:postgres credentials; update it to match POSTGRES_PASSWORD."
        ;;
    esac
  fi
fi

if [ "$preflight_failed" = true ]; then
  echo "" >&2
  echo "Preflight failed. Fix the errors above, then rerun." >&2
  exit 1
fi
echo "    Preflight OK"

requested_tag="$TAG"
if [ -z "$TAG" ]; then
  TAG="$(env_value ACR_LANGFUSE_TAG)"
fi
if [ -z "$TAG" ]; then
  TAG="latest-amd64"
fi
export ACR_LANGFUSE_TAG="$TAG"
if [ -n "$requested_tag" ]; then
  # An explicit --tag deploys all three application images from one release.
  export ACR_LANGFUSE_WEB_TAG="$TAG"
fi

compose=(docker compose --env-file "$ENV_FILE" -f docker-compose.yml -f docker-compose.acr.yml)

echo "==> Deploying Langfuse application images with tag: ${TAG}"
echo "    Env file: ${ENV_FILE}"
"${compose[@]}" config --images

if [ "$DO_BACKUP" = true ]; then
  echo "==> Backing up data before deploying..."
  ./scripts/backup-acr.sh --env-file "$ENV_FILE"
fi

# Finish pulling all three application images before Compose replaces any
# running container, so a failed pull leaves the current release untouched.
echo "==> Pulling application images..."
"${compose[@]}" pull --policy always langfuse-web langfuse-worker langfuse-ai-gateway
"${compose[@]}" pull --policy missing clickhouse minio redis postgres

echo "==> Recreating containers..."
"${compose[@]}" up -d --pull never --no-build --wait --wait-timeout 600

echo "==> Deployed application images (keep for rollback)"
for service in langfuse-web langfuse-worker langfuse-ai-gateway; do
  container_id="$("${compose[@]}" ps -q "$service" 2>/dev/null | head -n 1 || true)"
  if [ -z "$container_id" ]; then
    echo "    ${service}: container not found" >&2
    continue
  fi
  image="$(docker inspect --format '{{.Config.Image}}' "$container_id")"
  image_id="$(docker inspect --format '{{.Image}}' "$container_id")"
  printf '    %-18s %s\n' "$service" "$image"
  printf '    %-18s Image ID: %s\n' "" "$image_id"
done

wait_for_health() {
  local name="$1" url="$2" attempts="${3:-60}" i=1
  while [ "$i" -le "$attempts" ]; do
    if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
      echo "    ${name}: OK"
      return 0
    fi
    sleep 2
    i=$((i + 1))
  done
  echo "    ${name}: FAILED (${url})" >&2
  return 1
}

echo "==> Verifying release health..."
health_failed=false
wait_for_health "langfuse-web" "http://127.0.0.1:3000/langfuse/api/public/health?failIfDatabaseUnavailable=true" || health_failed=true
wait_for_health "langfuse-worker" "http://127.0.0.1:3030/api/health" || health_failed=true

if [ "$health_failed" = true ]; then
  echo "" >&2
  echo "ERROR: health verification failed. Inspect with:" >&2
  echo "  ${compose[*]} ps" >&2
  echo "  ${compose[*]} logs --tail 200 langfuse-web langfuse-worker" >&2
  exit 1
fi

if [ "$(uname -s)" = "Linux" ] && [ -d /run/systemd/system ]; then
  project="$("${compose[@]}" config --format json |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["name"])')"
  monitor=(./scripts/storage-monitor/install.sh --project "$project" --env-file "$ENV_FILE_ABS")
  if [ "$EUID" -ne 0 ]; then
    monitor=(sudo -- "${monitor[@]}")
  fi
  "${monitor[@]}"
else
  printf '\nStorage monitor setup skipped: the deployment host does not run systemd.\n' >&2
fi

echo ""
echo "==> Deploy complete: ${TAG}"
