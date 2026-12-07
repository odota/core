// Provisions up to RETRIEVER_COUNT Hetzner Cloud CPX02 retriever nodes running
// odota/retriever:latest (counting any already existing nodes with
// RETRIEVER_LABEL), and rotates all of their Primary IPv4 addresses on a
// schedule via the Hetzner Cloud Primary IPs API.
//
// Usage:
//   HETZNER_TOKEN=... RETRIEVER_SECRET=... RETRIEVER_COUNT=3 node dev/hetznerRetriever.ts
//
// Optional env vars:
//   RETRIEVER_COUNT=1                 # total retriever nodes to maintain (including already existing)
//   SERVER_TYPE=cpx02
//   LOCATIONS=""                      # comma-separated location preference, e.g. "fsn1,nbg1,hel1,sin"
//                                     # (default: any location where SERVER_TYPE is available, round-robin)
//   IMAGE=ubuntu-24.04
//   SERVER_NAME_PREFIX=odota-retriever
//   RETRIEVER_LABEL=role=odota-retriever  # Hetzner label(s) to tag the nodes
//   SSH_KEYS=24736594                 # comma-separated Hetzner SSH key names or IDs
//   SERVICE_REGISTRY_HOST=api.opendota.com
//   RETRIEVER_SECRET=""
//   RETRIEVER_PORT=80
//   RETRIEVER_IMAGE=odota/retriever:latest
//   ROTATE_INTERVAL_SEC=600           # IPv4 rotation interval in seconds (default: 10 min)
//   IP_HOLD_SEC=3000                  # hold unassigned Primary IPs for this many seconds before deleting (default: 50 min)
//   CREATE_ONLY=0                     # set to 1 to ensure RETRIEVER_COUNT nodes exist and exit without rotating
//   ROTATE_ONLY=0                     # set to 1 to skip creating nodes and only rotate existing ones
//   SERVER_ID=""                      # optional single server ID to rotate instead of all tagged nodes

import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const RETRIEVER_COUNT = Math.max(0, Number(process.env.RETRIEVER_COUNT || "1"));
const SERVER_TYPE = (process.env.SERVER_TYPE || "cpx02").toLowerCase();
const PREFERRED_LOCATIONS = (
  process.env.LOCATIONS ||
  process.env.LOCATION ||
  ""
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const IMAGE = process.env.IMAGE || "ubuntu-24.04";
const SERVER_NAME_PREFIX =
  process.env.SERVER_NAME_PREFIX || process.env.SERVER_NAME || "odota-retriever";
const RETRIEVER_LABEL = process.env.RETRIEVER_LABEL || "role=odota-retriever";
const LABELS: Record<string, string> = Object.fromEntries(
  RETRIEVER_LABEL.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf("=");
      return idx === -1
        ? [entry, "true"]
        : [entry.slice(0, idx).trim(), entry.slice(idx + 1).trim()];
    }),
);
const SSH_KEYS = (process.env.SSH_KEYS ?? "24736594")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
const SERVICE_REGISTRY_HOST =
  process.env.SERVICE_REGISTRY_HOST || "api.opendota.com";
const RETRIEVER_SECRET = process.env.RETRIEVER_SECRET || "";
const RETRIEVER_PORT = process.env.RETRIEVER_PORT || "80";
const RETRIEVER_IMAGE = process.env.RETRIEVER_IMAGE || "odota/retriever:latest";
const ROTATE_INTERVAL_SEC = Number(process.env.ROTATE_INTERVAL_SEC || "600");
const IP_HOLD_SEC = Number(process.env.IP_HOLD_SEC || "3000");
const CREATE_ONLY = process.env.CREATE_ONLY === "1";
const ROTATE_ONLY = process.env.ROTATE_ONLY === "1";
const EXISTING_SERVER_ID = process.env.SERVER_ID
  ? Number(process.env.SERVER_ID)
  : null;

const API_BASE = "https://api.hetzner.cloud/v1";
const HEADERS = {
  Authorization: `Bearer ${HETZNER_TOKEN}`,
  "Content-Type": "application/json",
};

type ServerTypeLocation = {
  id: number;
  name: string;
  available: boolean;
  deprecation?: unknown | null;
};

type ServerType = {
  id: number;
  name: string;
  architecture: string;
  cores: number;
  memory: number;
  deprecation?: unknown | null;
  locations: ServerTypeLocation[];
};

type HetznerServer = {
  id: number;
  name: string;
  status: string;
  server_type?: { name?: string; architecture?: string };
  location?: { name?: string };
  datacenter?: { location?: { name?: string } };
  public_net?: {
    ipv4?: { id: number; ip: string } | null;
  };
};

type HetznerAction = {
  id: number;
  command: string;
  status: "running" | "success" | "error";
  progress: number;
  error?: { code: string; message: string } | null;
};

type HetznerPrimaryIp = {
  id: number;
  name: string;
  ip: string;
  assignee_id: number | null;
  created: string;
  labels: Record<string, string>;
};

async function hetznerRequest<T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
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
  if (resp.status === 204) {
    return {} as T;
  }
  const text = await resp.text();
  return text ? JSON.parse(text) : ({} as T);
}

async function waitForAction(actionId: number): Promise<HetznerAction> {
  while (true) {
    const { action } = await hetznerRequest<{ action: HetznerAction }>(
      "GET",
      `/actions/${actionId}`,
    );
    if (action.status === "success") {
      return action;
    }
    if (action.status === "error") {
      throw new Error(
        `Action ${actionId} (${action.command}) failed: ${action.error?.code ?? "unknown"} - ${action.error?.message ?? ""}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

const userData = `#!/bin/bash
set -euo pipefail
exec > >(tee /var/log/odota-retriever-init.log) 2>&1

export DEBIAN_FRONTEND=noninteractive
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y curl ca-certificates
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

# Configure OpenDota retriever as a boot-once systemd service (no restart on exit/crash;
# starts fresh on each reboot after IPv4 rotation)
cat > /etc/systemd/system/retriever.service <<'EOF'
[Unit]
Description=OpenDota Retriever container
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=simple
Restart=no
TimeoutStartSec=0
ExecStartPre=-/usr/bin/docker rm -f retriever
ExecStart=/usr/bin/docker run --rm --name retriever --net=host --log-opt max-size=1g -e NODE_ENV=production -e RETRIEVER_PORT=${JSON.stringify(RETRIEVER_PORT)} -e ROLE=retriever -e SERVICE_REGISTRY_HOST=${JSON.stringify(SERVICE_REGISTRY_HOST)} -e RETRIEVER_SECRET=${JSON.stringify(RETRIEVER_SECRET)} ${JSON.stringify(RETRIEVER_IMAGE)}
ExecStop=/usr/bin/docker stop retriever

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now retriever.service
`;

async function createRetrieverServer(locationOffset = 0): Promise<HetznerServer> {
  const { server_types } = await hetznerRequest<{
    server_types: ServerType[];
  }>("GET", "/server_types?per_page=100");

  const st = server_types.find((t) => t.name.toLowerCase() === SERVER_TYPE);
  if (!st) {
    throw new Error(`Server type "${SERVER_TYPE}" not found in Hetzner API`);
  }

  const availableLocations = (st.locations || [])
    .filter((loc) => loc.available && !loc.deprecation)
    .map((loc) => loc.name.toLowerCase());

  const baseLocations = PREFERRED_LOCATIONS.length
    ? PREFERRED_LOCATIONS.filter((loc) => availableLocations.includes(loc))
    : availableLocations;

  if (!baseLocations.length) {
    throw new Error(
      `No available locations for ${SERVER_TYPE} (available: ${availableLocations.join(",") || "none"})`,
    );
  }

  // Round-robin starting location so multiple retrievers spread across datacenters
  const startIdx = locationOffset % baseLocations.length;
  const candidateLocations = [
    ...baseLocations.slice(startIdx),
    ...baseLocations.slice(0, startIdx),
  ];

  const serverName = `${SERVER_NAME_PREFIX}-${Date.now()}-${locationOffset}`;

  for (const location of candidateLocations) {
    console.log(
      "Creating %s (%s [%s] in %s)...",
      serverName,
      st.name,
      st.architecture,
      location,
    );
    const body: Record<string, unknown> = {
      name: serverName,
      server_type: st.name,
      location,
      image: IMAGE,
      start_after_create: true,
      user_data: userData,
      labels: LABELS,
    };
    if (SSH_KEYS.length) {
      body.ssh_keys = SSH_KEYS;
    }

    try {
      const data = await hetznerRequest<{
        server: HetznerServer;
        action?: HetznerAction;
      }>("POST", "/servers", body);
      if (data.action) {
        await waitForAction(data.action.id);
      }
      const s = data.server;
      console.log("Created retriever server:");
      console.log("  ID:      ", s.id);
      console.log("  Name:    ", s.name);
      console.log(
        "  Type:    ",
        s.server_type?.name,
        `(${s.server_type?.architecture})`,
      );
      console.log("  Location:", s.location?.name ?? s.datacenter?.location?.name);
      console.log("  IPv4:    ", s.public_net?.ipv4?.ip);
      console.log("  Status:  ", s.status);
      console.log("  Labels:  ", JSON.stringify(LABELS));
      console.log("Cloud-init log on host: /var/log/odota-retriever-init.log");
      return s;
    } catch (err) {
      console.warn(
        "Failed for %s@%s: %s",
        st.name,
        location,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  throw new Error(
    `Exhausted all available locations for ${SERVER_TYPE} without creating a server`,
  );
}

async function rotateServerIpv4(serverId: number): Promise<void> {
  const { server } = await hetznerRequest<{ server: HetznerServer }>(
    "GET",
    `/servers/${serverId}`,
  );
  const oldIpv4 = server.public_net?.ipv4;
  console.log(
    "[%s] Rotating IPv4 for %s (id=%s, current=%s)...",
    new Date().toISOString(),
    server.name,
    server.id,
    oldIpv4?.ip ?? "none",
  );

  // 1. Power off server (Hetzner requires server to be powered off to swap Primary IP)
  if (server.status !== "off") {
    const { action: offAction } = await hetznerRequest<{
      action: HetznerAction;
    }>("POST", `/servers/${server.id}/actions/poweroff`);
    await waitForAction(offAction.id);
  }

  // 2. Unassign old Primary IPv4 and tag unassigned_at so it is held for IP_HOLD_SEC
  // before deletion (prevents Hetzner's LIFO pool from immediately re-assigning it)
  if (oldIpv4?.id) {
    const { action: unassignAction } = await hetznerRequest<{
      action: HetznerAction;
    }>("POST", `/primary_ips/${oldIpv4.id}/actions/unassign`);
    await waitForAction(unassignAction.id);
    await hetznerRequest("PUT", `/primary_ips/${oldIpv4.id}`, {
      labels: {
        ...LABELS,
        unassigned_at: String(Math.floor(Date.now() / 1000)),
      },
    });
  }

  // 3. Allocate and assign a fresh Primary IPv4
  const created = await hetznerRequest<{
    primary_ip: { id: number; ip: string };
    action?: HetznerAction;
  }>("POST", "/primary_ips", {
    name: `${server.name}-ipv4-${Date.now()}`,
    type: "ipv4",
    assignee_type: "server",
    assignee_id: server.id,
    auto_delete: true,
    labels: LABELS,
  });
  if (created.action) {
    await waitForAction(created.action.id);
  }

  // 4. Power server back on (retriever.service starts fresh once on boot with new IPv4)
  const { action: onAction } = await hetznerRequest<{ action: HetznerAction }>(
    "POST",
    `/servers/${server.id}/actions/poweron`,
  );
  await waitForAction(onAction.id);

  console.log(
    "[%s] Rotated %s (id=%s): %s -> %s (holding old IP for %ss)",
    new Date().toISOString(),
    server.name,
    server.id,
    oldIpv4?.ip ?? "none",
    created.primary_ip.ip,
    IP_HOLD_SEC,
  );
}

async function cleanupExpiredPrimaryIps(): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  let page: number | null = 1;
  while (page !== null) {
    const data: {
      primary_ips: HetznerPrimaryIp[];
      meta?: { pagination?: { next_page: number | null } };
    } = await hetznerRequest(
      "GET",
      `/primary_ips?label_selector=${encodeURIComponent(RETRIEVER_LABEL)}&per_page=50&page=${page}`,
    );
    for (const pip of data.primary_ips) {
      if (pip.assignee_id !== null) {
        continue;
      }
      const unassignedAt = pip.labels?.unassigned_at
        ? Number(pip.labels.unassigned_at)
        : Math.floor(Date.parse(pip.created) / 1000);
      const ageSec = nowSec - unassignedAt;
      if (ageSec >= IP_HOLD_SEC) {
        console.log(
          "[%s] Deleting expired held Primary IP %s (id=%s, held %ss)",
          new Date().toISOString(),
          pip.ip,
          pip.id,
          ageSec,
        );
        await hetznerRequest("DELETE", `/primary_ips/${pip.id}`);
      }
    }
    page = data.meta?.pagination?.next_page ?? null;
  }
}

async function listTaggedRetrievers(): Promise<HetznerServer[]> {
  const servers: HetznerServer[] = [];
  let page: number | null = 1;
  while (page !== null) {
    const data: {
      servers: HetznerServer[];
      meta?: { pagination?: { next_page: number | null } };
    } = await hetznerRequest(
      "GET",
      `/servers?label_selector=${encodeURIComponent(RETRIEVER_LABEL)}&per_page=50&page=${page}`,
    );
    servers.push(...data.servers);
    page = data.meta?.pagination?.next_page ?? null;
  }
  return servers;
}

if (!EXISTING_SERVER_ID && !ROTATE_ONLY) {
  const existing = await listTaggedRetrievers();
  console.log(
    "Found %s existing retriever node(s) matching %s (target: %s)",
    existing.length,
    RETRIEVER_LABEL,
    RETRIEVER_COUNT,
  );
  for (const s of existing) {
    console.log(
      "  - %s (id=%s, status=%s, location=%s, ip=%s)",
      s.name,
      s.id,
      s.status,
      s.location?.name ?? s.datacenter?.location?.name ?? "unknown",
      s.public_net?.ipv4?.ip ?? "none",
    );
  }
  const toCreate = Math.max(0, RETRIEVER_COUNT - existing.length);
  for (let i = 0; i < toCreate; i++) {
    await createRetrieverServer(existing.length + i);
  }
  if (CREATE_ONLY) {
    process.exit(0);
  }
}

console.log(
  "Starting IPv4 rotation loop every %ss (hold=%ss, Ctrl+C to stop)...",
  ROTATE_INTERVAL_SEC,
  IP_HOLD_SEC,
);

while (true) {
  await new Promise((resolve) =>
    setTimeout(resolve, ROTATE_INTERVAL_SEC * 1000),
  );
  const ids = EXISTING_SERVER_ID
    ? [EXISTING_SERVER_ID]
    : (await listTaggedRetrievers()).map((s) => s.id);
  for (const id of ids) {
    try {
      await rotateServerIpv4(id);
    } catch (err) {
      console.error(
        "Failed to rotate IPv4 for server %s:",
        id,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  try {
    await cleanupExpiredPrimaryIps();
  } catch (err) {
    console.error(
      "Failed to clean up expired Primary IPs:",
      err instanceof Error ? err.message : String(err),
    );
  }
}
