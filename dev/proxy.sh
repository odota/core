#!/bin/bash
# Deploys a standalone Steam API reverse proxy + service-registry heartbeat
# using stock nginx + systemd + curl (no Node/Docker required).
#
# Usage:
#   SERVICE_REGISTRY_HOST=api.opendota.com RETRIEVER_SECRET=secret EXTERNAL=1 sudo -E bash dev/proxy.sh
# Optional env vars:
#   PROXY_PORT=80
#   EXTERNAL=1 (set when the host should register its public IP via /ip)

set -euo pipefail

PROXY_PORT="${PROXY_PORT:-80}"
SERVICE_REGISTRY_HOST="${SERVICE_REGISTRY_HOST:-}"
RETRIEVER_SECRET="${RETRIEVER_SECRET:-}"
EXTERNAL="${EXTERNAL:-}"

if ! command -v nginx >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y nginx curl
fi

# Configure nginx reverse proxy to api.steampowered.com + /healthz
cat <<EOF >/etc/nginx/sites-available/odota-proxy
server {
    listen ${PROXY_PORT};
    resolver 1.1.1.1 8.8.8.8 valid=60s;

    location = /healthz {
        access_log off;
        return 200 "ok";
    }

    location / {
        set \$steam "http://api.steampowered.com";
        proxy_pass \$steam\$request_uri;
        proxy_set_header Host api.steampowered.com;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_connect_timeout 5s;
        proxy_read_timeout 30s;
    }
}
EOF

rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/odota-proxy /etc/nginx/sites-enabled/odota-proxy
nginx -t
systemctl enable nginx
systemctl reload-or-restart nginx

# Install service-registry heartbeat script
cat <<'EOF' >/usr/local/bin/odota-proxy-register.sh
#!/bin/bash
set -euo pipefail

if [ -z "${SERVICE_REGISTRY_HOST:-}" ]; then
  echo "SERVICE_REGISTRY_HOST not set, exiting"
  exit 0
fi

if [ -n "${EXTERNAL:-}" ]; then
  IP="$(curl -4 -fsS -m 5 "https://${SERVICE_REGISTRY_HOST}/ip")"
else
  IP="$(hostname -I | awk '{print $1}')"
fi

HOST="${IP}"
if [ -n "${PROXY_PORT:-}" ] && [ "${PROXY_PORT}" != "80" ]; then
  HOST="${IP}:${PROXY_PORT}"
fi

REGISTER_URL="https://${SERVICE_REGISTRY_HOST}/register/proxy/${HOST}?key=${RETRIEVER_SECRET:-}"
echo "Registering proxy at ${HOST} -> https://${SERVICE_REGISTRY_HOST}/register/proxy/${HOST}"

while true; do
  curl -fsS -m 5 -X POST "${REGISTER_URL}" >/dev/null || true
  sleep 5
done
EOF
chmod +x /usr/local/bin/odota-proxy-register.sh

# Install systemd unit with environment variables
cat <<EOF >/etc/systemd/system/odota-proxy-register.service
[Unit]
Description=OpenDota Steam API Proxy Registry Heartbeat
After=network-online.target nginx.service
Wants=network-online.target

[Service]
Type=simple
Environment="PROXY_PORT=${PROXY_PORT}"
Environment="SERVICE_REGISTRY_HOST=${SERVICE_REGISTRY_HOST}"
Environment="RETRIEVER_SECRET=${RETRIEVER_SECRET}"
Environment="EXTERNAL=${EXTERNAL}"
ExecStart=/usr/local/bin/odota-proxy-register.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable odota-proxy-register.service
systemctl restart odota-proxy-register.service
