#!/bin/bash
set -euo pipefail

SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST:-api.opendota.com}"
RETRIEVER_SECRET="${RETRIEVER_SECRET:-REPLACE_ME}"
PROXY_PORT="${PROXY_PORT:-80}"

sudo iptables -w -A INPUT -p tcp --dport "${PROXY_PORT}" -j ACCEPT
sudo iptables -w -A INPUT -p tcp --dport 5600 -j ACCEPT

sudo docker run -d --name parseServer --restart=always --net=host --log-opt max-size=1g \
  -e SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST}" \
  -e RETRIEVER_SECRET="${RETRIEVER_SECRET}" \
  odota/parser-haste || sudo docker start parseServer

# Also configure this host as a Steam API proxy node
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${SCRIPT_DIR}/proxy.sh" ]; then
  sudo PROXY_PORT="${PROXY_PORT}" SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST}" RETRIEVER_SECRET="${RETRIEVER_SECRET}" bash "${SCRIPT_DIR}/proxy.sh"
else
  curl -fsSL https://raw.githubusercontent.com/odota/core/master/dev/proxy.sh | \
    sudo PROXY_PORT="${PROXY_PORT}" SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST}" RETRIEVER_SECRET="${RETRIEVER_SECRET}" bash
fi

# If not using service registry, also run the parser queue/insert and use localhost Java parser
# sudo docker run -d --name=parser --restart=always --net=host --log-opt max-size=1g -e SERVICE_REGISTRY_HOST= -e PARSER_HOST=localhost:5600 -e PARSER_PARALLELISM=4 -e PROVIDER=gce -e PORT=80 -e ROLE=parser odota/core:latest sh -c "npm start"
# sudo docker start parser
