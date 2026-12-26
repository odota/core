#!/bin/bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST:-api.opendota.com}"
RETRIEVER_SECRET="${RETRIEVER_SECRET:-}"
PROXY_PORT="${PROXY_PORT:-80}"
ENABLE_PROXY="${ENABLE_PROXY:-1}"

if ! command -v docker >/dev/null 2>&1; then
  curl -sSL https://get.docker.com/ | sh
fi
sudo systemctl enable --now docker || true

sudo docker run -d --name parseServer --restart=always --net=host --log-opt max-size=1g \
  -e SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST}" \
  -e RETRIEVER_SECRET="${RETRIEVER_SECRET}" \
  -e EXTERNAL=1 \
  odota/parser-haste || sudo docker start parseServer

# Also configure this host as an external Steam API proxy node
if [ "${ENABLE_PROXY}" = "1" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
  if [ -n "${SCRIPT_DIR}" ] && [ -f "${SCRIPT_DIR}/proxy.sh" ]; then
    sudo PROXY_PORT="${PROXY_PORT}" SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST}" RETRIEVER_SECRET="${RETRIEVER_SECRET}" EXTERNAL=1 bash "${SCRIPT_DIR}/proxy.sh"
  else
    curl -fsSL https://raw.githubusercontent.com/odota/core/master/dev/proxy.sh | \
      sudo PROXY_PORT="${PROXY_PORT}" SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST}" RETRIEVER_SECRET="${RETRIEVER_SECRET}" EXTERNAL=1 bash
  fi
fi
