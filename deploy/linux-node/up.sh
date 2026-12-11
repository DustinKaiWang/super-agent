#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
ENV_FILE="$SCRIPT_DIR/.env"

usage() {
  cat <<'EOF'
Usage: ./up.sh [--pull] [--no-pull] [VERSION]

Options:
  --pull     Pull the image before starting (default)
  --no-pull  Skip pulling and use a local image, such as one loaded with docker load
  -h, --help Show this help

VERSION is an image tag such as v0.1.2 or 0.1.2. It overrides NODE_APP_VERSION for this run.
EOF
}

ensure_env() {
  if [ -f "$ENV_FILE" ]; then
    return
  fi
  cat > "$ENV_FILE" <<'EOF'
NODE_IMAGE=ghcr.io/dustinkaiwang/super-agent-node
NODE_APP_VERSION=latest
NODE_NAME=linux-docker-node
NODE_PORT=28731
NODE_HOSTNAME=super-agent-node
NODE_ID=
EOF
  echo "[up] Created default .env at: $ENV_FILE"
}

select_compose() {
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
  else
    echo "[up] Error: Docker Compose is required. Install Docker or docker-compose." >&2
    exit 1
  fi
}

normalize_version() {
  local version="$1"
  version="${version#v}"
  if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "[up] Error: invalid image version '$1'. Use v0.1.2 or 0.1.2." >&2
    exit 1
  fi
  printf '%s\n' "$version"
}

wait_for_status() {
  local url="http://127.0.0.1:${NODE_PORT:-28731}/local/status"
  local attempts=60
  echo "[up] Waiting for health endpoint: $url"
  for _ in $(seq 1 "$attempts"); do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS "$url" >/dev/null 2>&1; then
        echo "[up] Node is healthy."
        return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -qO- "$url" >/dev/null 2>&1; then
        echo "[up] Node is healthy."
        return 0
      fi
    else
      echo "[up] Warning: curl/wget unavailable; skipping HTTP health check." >&2
      return 0
    fi
    sleep 1
  done
  echo "[up] Error: health endpoint did not become ready within ${attempts} seconds." >&2
  "${COMPOSE[@]}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" logs --tail=100
  return 1
}

DO_PULL=1
VERSION_ARG=""
VERSION_SET=0

while [ $# -gt 0 ]; do
  case "$1" in
    --pull)
      DO_PULL=1
      shift
      ;;
    --no-pull)
      DO_PULL=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [ "$VERSION_SET" -eq 1 ]; then
        echo "[up] Unknown or duplicate argument: $1" >&2
        usage >&2
        exit 1
      fi
      VERSION_ARG="$(normalize_version "$1")"
      VERSION_SET=1
      shift
      ;;
  esac
done

ensure_env
select_compose
set -a
. "$ENV_FILE"
set +a

if [ "$VERSION_SET" -eq 1 ]; then
  NODE_APP_VERSION="$VERSION_ARG"
fi
export NODE_IMAGE NODE_APP_VERSION NODE_NAME NODE_PORT NODE_HOSTNAME NODE_ID

echo "[up] Image: ${NODE_IMAGE}:${NODE_APP_VERSION}"
if [ "$DO_PULL" -eq 1 ]; then
  echo "[up] Pulling image..."
  "${COMPOSE[@]}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" pull
else
  echo "[up] Skipping image pull; using a local image."
fi

echo "[up] Starting container..."
"${COMPOSE[@]}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --remove-orphans
wait_for_status
echo "[up] Node started: ${NODE_IMAGE}:${NODE_APP_VERSION} on port ${NODE_PORT:-28731}"
