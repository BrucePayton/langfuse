#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

usage() {
  cat <<'EOF'
Usage: ./scripts/backup-acr.sh [options]

Back up runtime data for Postgres, ClickHouse, and MinIO BEFORE deploying or
running schema migrations.

Note: Pushing Postgres/ClickHouse/MinIO images to ACR only pins software
versions — it does NOT back up your database or object-storage volumes.

Options:
  --out-dir <dir>   Output directory (default: ./backups/langfuse-<timestamp>)
  --env-file <path> Compose env file (default: .env)
  --release-file <path>
                    Release manifest written by build-acr.sh (e.g. release.env)
  --pg-only         Only dump Postgres (skip ClickHouse and MinIO volume archives)
  -h, --help        Show this help message
EOF
}

ENV_FILE=".env"
RELEASE_FILE=""
OUT_DIR=""
PG_ONLY=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --release-file) RELEASE_FILE="$2"; shift 2 ;;
    --pg-only) PG_ONLY=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: ${ENV_FILE} not found." >&2
  exit 1
fi

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="./backups/langfuse-${TIMESTAMP}"
fi
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

compose=(docker compose --env-file "$ENV_FILE")
if [ -n "$RELEASE_FILE" ]; then
  compose+=(--env-file "$RELEASE_FILE")
fi
compose+=(-f docker-compose.yml -f docker-compose.acr.yml)

# Resolve compose project name for volume names.
PROJECT_NAME="$("${compose[@]}" config --format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["name"])')"

echo "==> Starting Langfuse data backup"
echo "    Project : ${PROJECT_NAME}"
echo "    Out dir : ${OUT_DIR}"

# 1. Postgres logical dump (safe while running)
echo "==> Dumping Postgres..."
PG_DUMP_FILE="${OUT_DIR}/postgres.dump"
"${compose[@]}" exec -T postgres sh -c 'pg_dump -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}" --format=custom --no-owner --no-privileges' > "${PG_DUMP_FILE}"
if [[ ! -s "${PG_DUMP_FILE}" ]]; then
  echo "ERROR: Postgres dump file is empty: ${PG_DUMP_FILE}" >&2
  exit 1
fi
echo "    Postgres dump OK ($(du -h "${PG_DUMP_FILE}" | awk '{print $1}'))"

# 2. ClickHouse & MinIO volume archives
if [[ "$PG_ONLY" == false ]]; then
  echo "==> Archiving ClickHouse and MinIO data volumes..."
  echo "    (Tip: for strictest consistency during major upgrades, stop langfuse-web and langfuse-worker first.)"

  archive_volume() {
    local suffix="$1"
    local filename="$2"
    local vol_name="${PROJECT_NAME}_${suffix}"

    if ! docker volume inspect "${vol_name}" >/dev/null 2>&1; then
      echo "WARNING: Docker volume ${vol_name} not found; skipping." >&2
      return 0
    fi

    docker run --rm \
      -v "${vol_name}:/source:ro" \
      -v "${OUT_DIR}:/backup" \
      alpine:3.20 \
      tar czf "/backup/${filename}" -C /source .

    echo "    Volume ${vol_name} -> ${filename} ($(du -h "${OUT_DIR}/${filename}" | awk '{print $1}'))"
  }

  archive_volume "langfuse_clickhouse_data" "clickhouse-data.tar.gz"
  archive_volume "langfuse_minio_data" "minio-data.tar.gz"
fi

# 3. Record running container images & checksums
MANIFEST="${OUT_DIR}/manifest.txt"
{
  echo "timestamp_utc=${TIMESTAMP}"
  echo "project=${PROJECT_NAME}"
  echo "git_commit=$(git rev-parse HEAD 2>/dev/null || echo unknown)"
  echo ""
  echo "[running_images]"
  "${compose[@]}" ps --format '{{.Service}} {{.Image}} {{.State}}' 2>/dev/null || true
  echo ""
  echo "[files_sha256]"
  (cd "${OUT_DIR}" && shasum -a 256 postgres.dump clickhouse-data.tar.gz minio-data.tar.gz 2>/dev/null || sha256sum postgres.dump clickhouse-data.tar.gz minio-data.tar.gz 2>/dev/null || true)
} > "${MANIFEST}"

echo "==> Backup complete: ${OUT_DIR}"
echo "    Manifest: ${MANIFEST}"
