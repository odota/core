// Provisions a Hetzner Cloud CCX43 backend node in Helsinki (hel1) with a
// dedicated 3.6 TB (3600 GB) ClickHouse volume and deploys Postgres, Redis,
// ClickHouse, and odota/core via cloud-init + systemd.
//
// Usage:
//   HETZNER_TOKEN=... ENV_FILE=.env SSH_KEYS="my-key" node dev/hetznerBackend.ts
//
// Optional env vars:
//   SERVER_TYPE=ccx43
//   LOCATION=hel1
//   IMAGE=ubuntu-24.04
//   SERVER_NAME=odota-backend-<timestamp>
//   CLICKHOUSE_VOLUME_SIZE_GB=3600
//   CLICKHOUSE_VOLUME_ID=""     # reuse an existing Hetzner volume ID instead of creating one
//   CLICKHOUSE_VOLUME_NAME=odota-clickhouse-<timestamp>
//   SSH_KEYS=24736594            # comma-separated Hetzner SSH key names or IDs
//   FIREWALL_ID=""               # reuse an existing Hetzner Cloud Firewall ID
//   FIREWALL_NAME=odota-backend  # firewall name to reuse or create (allows only 22, 80, 443, ICMP)
//   SSH_SOURCE_IPS="0.0.0.0/0,::/0"  # comma-separated CIDRs allowed on TCP port 22
//   ENV_FILE=""                 # local .env file to install at /etc/odota.env on the server
//   POSTGRES_IMAGE=postgres:19
//   POSTGRES_PGDATA=/var/lib/postgresql/data/pgdata-19
//   CLICKHOUSE_IMAGE=clickhouse/clickhouse-server:26.10
//   REDIS_IMAGE=redis:7
//   CORE_IMAGE=odota/core:latest
//   PARSER_IMAGE=odota/parser-haste  # replay parser (parseServer container, port 5600)
//   PARSER_CPUS=12              # CPU limit (docker --cpus) for the parseServer container
//   PARSER_MEMORY=24g           # memory limit (docker --memory) for the parseServer container

import fs from "node:fs";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const SERVER_TYPE = process.env.SERVER_TYPE || "ccx43";
const LOCATION = process.env.LOCATION || "hel1";
const IMAGE = process.env.IMAGE || "ubuntu-24.04";
const TIMESTAMP = Date.now();
const SERVER_NAME = process.env.SERVER_NAME || `odota-backend-${TIMESTAMP}`;
const CLICKHOUSE_VOLUME_SIZE_GB = Number(
  process.env.CLICKHOUSE_VOLUME_SIZE_GB || "3600",
);
const EXISTING_VOLUME_ID = process.env.CLICKHOUSE_VOLUME_ID
  ? Number(process.env.CLICKHOUSE_VOLUME_ID)
  : null;
const CLICKHOUSE_VOLUME_NAME =
  process.env.CLICKHOUSE_VOLUME_NAME || `odota-clickhouse-${TIMESTAMP}`;
const SSH_KEYS = (process.env.SSH_KEYS ?? "24736594")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
const EXISTING_FIREWALL_ID = process.env.FIREWALL_ID
  ? Number(process.env.FIREWALL_ID)
  : null;
const FIREWALL_NAME = process.env.FIREWALL_NAME || "odota-backend";
const SSH_SOURCE_IPS = (process.env.SSH_SOURCE_IPS || "0.0.0.0/0,::/0")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ENV_FILE = process.env.ENV_FILE || "";
const POSTGRES_IMAGE = process.env.POSTGRES_IMAGE || "postgres:19";
const POSTGRES_PGDATA =
  process.env.POSTGRES_PGDATA || "/var/lib/postgresql/data/pgdata-19";
const CLICKHOUSE_IMAGE =
  process.env.CLICKHOUSE_IMAGE || "clickhouse/clickhouse-server:26.10";
const REDIS_IMAGE = process.env.REDIS_IMAGE || "redis:7";
const CORE_IMAGE = process.env.CORE_IMAGE || "odota/core:latest";
const PARSER_IMAGE = process.env.PARSER_IMAGE || "odota/parser-haste";
const PARSER_CPUS = Number(process.env.PARSER_CPUS || "12");
if (!Number.isFinite(PARSER_CPUS) || PARSER_CPUS <= 0) {
  throw new Error("PARSER_CPUS must be a positive number");
}
const PARSER_MEMORY = process.env.PARSER_MEMORY || "24g";

const API_BASE = "https://api.hetzner.cloud/v1";
const HEADERS = {
  Authorization: `Bearer ${HETZNER_TOKEN}`,
  "Content-Type": "application/json",
};

type HetznerVolume = {
  id: number;
  name: string;
  size: number;
  linux_device: string;
  location: { name: string };
};

type HetznerFirewall = {
  id: number;
  name: string;
};

async function hetznerRequest<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, {
    method,
    headers: HEADERS,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!resp.ok) {
    throw new Error(
      `Hetzner ${method} ${path} error (${resp.status}): ${await resp.text()}`,
    );
  }
  return resp.json();
}

let volume: HetznerVolume;
if (EXISTING_VOLUME_ID) {
  console.log("Fetching existing ClickHouse volume %s...", EXISTING_VOLUME_ID);
  const res = await hetznerRequest<{ volume: HetznerVolume }>(
    "GET",
    `/volumes/${EXISTING_VOLUME_ID}`,
  );
  volume = res.volume;
} else {
  console.log(
    "Creating %s GB ClickHouse volume %s in %s...",
    CLICKHOUSE_VOLUME_SIZE_GB,
    CLICKHOUSE_VOLUME_NAME,
    LOCATION,
  );
  const res = await hetznerRequest<{ volume: HetznerVolume }>(
    "POST",
    "/volumes",
    {
      name: CLICKHOUSE_VOLUME_NAME,
      size: CLICKHOUSE_VOLUME_SIZE_GB,
      location: LOCATION,
      format: "ext4",
      automount: false,
      labels: { role: "odota-clickhouse" },
    },
  );
  volume = res.volume;
}

console.log(
  "Using volume %s (%s, %s GB, device %s)",
  volume.id,
  volume.name,
  volume.size,
  volume.linux_device,
);

let firewall: HetznerFirewall;
if (EXISTING_FIREWALL_ID) {
  console.log("Fetching existing firewall %s...", EXISTING_FIREWALL_ID);
  const res = await hetznerRequest<{ firewall: HetznerFirewall }>(
    "GET",
    `/firewalls/${EXISTING_FIREWALL_ID}`,
  );
  firewall = res.firewall;
} else {
  const existing = await hetznerRequest<{ firewalls: HetznerFirewall[] }>(
    "GET",
    `/firewalls?name=${encodeURIComponent(FIREWALL_NAME)}`,
  );
  if (existing.firewalls.length > 0) {
    firewall = existing.firewalls[0];
    console.log(
      "Reusing existing firewall %s (%s)",
      firewall.id,
      firewall.name,
    );
  } else {
    console.log("Creating Hetzner Cloud Firewall %s...", FIREWALL_NAME);
    const res = await hetznerRequest<{ firewall: HetznerFirewall }>(
      "POST",
      "/firewalls",
      {
        name: FIREWALL_NAME,
        labels: { role: "odota-backend" },
        rules: [
          {
            direction: "in",
            protocol: "tcp",
            port: "22",
            source_ips: SSH_SOURCE_IPS,
            description: "Allow SSH",
          },
          {
            direction: "in",
            protocol: "tcp",
            port: "80",
            source_ips: ["0.0.0.0/0", "::/0"],
            description: "Allow HTTP",
          },
          {
            direction: "in",
            protocol: "tcp",
            port: "443",
            source_ips: ["0.0.0.0/0", "::/0"],
            description: "Allow HTTPS",
          },
          {
            direction: "in",
            protocol: "icmp",
            source_ips: ["0.0.0.0/0", "::/0"],
            description: "Allow ICMP",
          },
        ],
      },
    );
    firewall = res.firewall;
    console.log("Created firewall %s (%s)", firewall.id, firewall.name);
  }
}

const envFileBase64 = ENV_FILE
  ? fs.readFileSync(ENV_FILE).toString("base64")
  : "";

const userData = `#!/bin/bash
set -euo pipefail
exec > >(tee /var/log/odota-backend-init.log) 2>&1

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates iptables

# Open HTTP port 80
iptables -w -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || \\
  iptables -w -A INPUT -p tcp --dport 80 -j ACCEPT

# Install Docker
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

# Install /etc/odota.env if provided
touch /etc/odota.env
chmod 600 /etc/odota.env
${
  envFileBase64
    ? `echo ${JSON.stringify(envFileBase64)} | base64 -d > /etc/odota.env`
    : "# Populate /etc/odota.env before starting backend if needed"
}

# Wait for the attached Hetzner ClickHouse volume device
CH_DEV=${JSON.stringify(volume.linux_device)}
for i in $(seq 1 60); do
  [ -b "$CH_DEV" ] && break
  sleep 1
done
if [ ! -b "$CH_DEV" ]; then
  echo "ClickHouse volume device $CH_DEV not found" >&2
  exit 1
fi

# Format only if no filesystem exists yet
if ! blkid "$CH_DEV" >/dev/null 2>&1; then
  mkfs.ext4 -F "$CH_DEV"
fi

UNIT_DIR=/etc/systemd/system
mkdir -p /var/lib/postgresql/data /var/lib/clickhouse /var/lib/redis

# Systemd mount unit for ClickHouse volume
CH_MOUNT_UNIT="$(systemd-escape -p --suffix=mount /var/lib/clickhouse)"
cat > "$UNIT_DIR/$CH_MOUNT_UNIT" <<EOF
[Unit]
Description=Hetzner ClickHouse volume ($CH_DEV)

[Mount]
What=$CH_DEV
Where=/var/lib/clickhouse
Type=ext4
Options=discard,defaults,nofail

[Install]
WantedBy=multi-user.target
EOF

# Helper matching dev/backend.sh container service pattern
container_unit() {
  local name="$1" mnt="$2" after="$3"; shift 3
  local requires=""
  [ -n "$mnt" ] && requires="RequiresMountsFor=$mnt"
  cat > "$UNIT_DIR/$name.service" <<EOF
[Unit]
Description=$name container
Requires=docker.service
After=docker.service network-online.target $after
Wants=network-online.target
$requires

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=0
ExecStart=/usr/bin/docker run --rm --name $name --log-opt max-size=1g --net=host $*
ExecStop=/usr/bin/docker stop $name

[Install]
WantedBy=multi-user.target
EOF
}

container_unit postgres "" "" \\
  -e PGDATA=${POSTGRES_PGDATA} \\
  -e POSTGRES_HOST_AUTH_METHOD=trust \\
  -v /var/lib/postgresql/data:/var/lib/postgresql/data \\
  ${POSTGRES_IMAGE}

container_unit clickhouse /var/lib/clickhouse "" \\
  -e CLICKHOUSE_SKIP_USER_SETUP=1 \\
  -v /var/lib/clickhouse:/var/lib/clickhouse \\
  ${CLICKHOUSE_IMAGE}

container_unit redis "" "" \\
  -v /var/lib/redis:/data \\
  ${REDIS_IMAGE} /usr/local/bin/redis-server

container_unit parseServer "" "" \\
  --cpus=${PARSER_CPUS} --memory=${PARSER_MEMORY} \\
  --env-file /etc/odota.env \\
  ${PARSER_IMAGE}

container_unit backend "" "postgres.service redis.service clickhouse.service parseServer.service" \\
  --env-file /etc/odota.env \\
  -e GROUP=backend -e FRONTEND_PORT=80 \\
  ${CORE_IMAGE} sh -c "npm start"

systemctl daemon-reload
systemctl enable --now "$CH_MOUNT_UNIT"
systemctl enable --now postgres.service clickhouse.service redis.service parseServer.service backend.service
`;

const serverBody: Record<string, unknown> = {
  name: SERVER_NAME,
  server_type: SERVER_TYPE,
  location: LOCATION,
  image: IMAGE,
  volumes: [volume.id],
  firewalls: [{ firewall: firewall.id }],
  automount: false,
  start_after_create: true,
  user_data: userData,
  labels: { role: "odota-backend" },
};
if (SSH_KEYS.length) {
  serverBody.ssh_keys = SSH_KEYS;
}

console.log(
  "Creating Hetzner server %s (%s in %s) with ClickHouse volume %s...",
  SERVER_NAME,
  SERVER_TYPE,
  LOCATION,
  volume.id,
);

const data = await hetznerRequest<{
  server: {
    id: number;
    name: string;
    status: string;
    server_type?: { name?: string; architecture?: string };
    location?: { name?: string };
    datacenter?: { location?: { name?: string } };
    public_net?: { ipv4?: { ip?: string } };
  };
}>("POST", "/servers", serverBody);

const s = data.server;
console.log("Created backend server:");
console.log("  ID:                ", s.id);
console.log("  Name:              ", s.name);
console.log(
  "  Type:              ",
  s.server_type?.name,
  `(${s.server_type?.architecture})`,
);
console.log("  Location:          ", s.location?.name ?? s.datacenter?.location?.name);
console.log("  IPv4:              ", s.public_net?.ipv4?.ip);
console.log("  Status:            ", s.status);
console.log("  ClickHouse Volume: ", volume.id, `(${volume.size} GB @ ${volume.linux_device})`);
console.log("  Firewall:          ", firewall.id, `(${firewall.name})`);
console.log("Cloud-init log on host: /var/log/odota-backend-init.log");
