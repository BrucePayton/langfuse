#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

usage() {
  cat <<'EOF'
Usage: ./scripts/build-acr.sh [options]

Build langfuse-web (with NEXT_PUBLIC_BASE_PATH=/langfuse), langfuse-worker, and
langfuse-ai-gateway from the current working tree, tagging all three with a
deterministic commit tag (4-<short-sha>-amd64) and optionally latest-amd64.

Options:
  --push            Push built images to ACR after building
  --no-latest       Do not tag or push the latest-amd64 alias
  --tag <tag>       Override the release tag (default: 4-<short-sha>-amd64)
  --platform <plat> Target platform (default: linux/amd64)
  --env-file <path> Read ACR_IMAGE_ROOT from env file if unset (default: .env)
  -h, --help        Show this help message
EOF
}

PUSH=false
TAG_LATEST=true
RELEASE_TAG=""
PLATFORM="${ACR_IMAGE_PLATFORM:-linux/amd64}"
ENV_FILE=".env"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --push) PUSH=true; shift ;;
    --no-latest) TAG_LATEST=false; shift ;;
    --tag) RELEASE_TAG="$2"; shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ -z "${ACR_IMAGE_ROOT:-}" && -f "$ENV_FILE" ]]; then
  ACR_IMAGE_ROOT="$(grep -E '^ACR_IMAGE_ROOT=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//')"
fi

if [[ -z "${ACR_IMAGE_ROOT:-}" ]]; then
  echo "ERROR: ACR_IMAGE_ROOT is not set (export it or define it in ${ENV_FILE})." >&2
  exit 1
fi

GIT_SHA="$(git rev-parse HEAD)"
GIT_SHORT_SHA="$(git rev-parse --short=9 HEAD)"
DIRTY_STATUS="$(git status --porcelain)"
if [[ -n "$DIRTY_STATUS" ]]; then
  echo "WARNING: Working tree has uncommitted changes; build will include local edits on top of ${GIT_SHORT_SHA}." >&2
fi

if [[ -z "$RELEASE_TAG" ]]; then
  RELEASE_TAG="4-${GIT_SHORT_SHA}-amd64"
fi

LATEST_TAG="latest-amd64"
WEB_IMG="${ACR_IMAGE_ROOT}/langfuse"
WORKER_IMG="${ACR_IMAGE_ROOT}/langfuse-worker"
GATEWAY_IMG="${ACR_IMAGE_ROOT}/ai-gateway"

echo "==> Building ACR release from commit ${GIT_SHA}"
echo "    Platform   : ${PLATFORM}"
echo "    Release tag: ${RELEASE_TAG}"
echo "    Latest tag : $([[ "$TAG_LATEST" == true ]] && echo "$LATEST_TAG" || echo "(skipped)")"
echo "    Push       : ${PUSH}"

build_one() {
  local name="$1"
  local context="$2"
  local dockerfile="$3"
  local repo="$4"
  shift 4

  local tags=(-t "${repo}:${RELEASE_TAG}")
  if [[ "$TAG_LATEST" == true ]]; then
    tags+=(-t "${repo}:${LATEST_TAG}")
  fi

  echo ""
  echo "==> Building ${name} (${repo}:${RELEASE_TAG})..."
  docker build \
    --platform "${PLATFORM}" \
    -f "${dockerfile}" \
    "$@" \
    "${tags[@]}" \
    "${context}"
}

build_one "langfuse-web" "." "web/Dockerfile" "${WEB_IMG}" \
  --build-arg "NEXT_PUBLIC_BASE_PATH=/langfuse" \
  --build-arg "NEXT_PUBLIC_BUILD_ID=${GIT_SHORT_SHA}"

build_one "langfuse-worker" "." "worker/Dockerfile" "${WORKER_IMG}" \
  --build-arg "NEXT_PUBLIC_BUILD_ID=${GIT_SHORT_SHA}"

build_one "langfuse-ai-gateway" "./ai-gateway" "ai-gateway/Dockerfile" "${GATEWAY_IMG}" \
  --build-arg "BUILD_ID=${GIT_SHORT_SHA}"

if [[ "$PUSH" == true ]]; then
  echo ""
  echo "==> Pushing images to ${ACR_IMAGE_ROOT}..."
  for repo in "${WEB_IMG}" "${WORKER_IMG}" "${GATEWAY_IMG}"; do
    docker push "${repo}:${RELEASE_TAG}"
    if [[ "$TAG_LATEST" == true ]]; then
      docker push "${repo}:${LATEST_TAG}"
    fi
  done
fi

echo ""
echo "==> Build summary (save for rollback)"
echo "GIT_COMMIT=${GIT_SHA}"
echo "ACR_LANGFUSE_TAG=${RELEASE_TAG}"
for repo in "${WEB_IMG}" "${WORKER_IMG}" "${GATEWAY_IMG}"; do
  ref="${repo}:${RELEASE_TAG}"
  digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "${ref}" 2>/dev/null || true)"
  image_id="$(docker image inspect --format '{{.Id}}' "${ref}" 2>/dev/null || true)"
  echo "  ${ref} -> ${digest:-${image_id}}"
done
