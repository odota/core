// Provisions a Hetzner Cloud CX (x86) or CAX (ARM64) instance via the Hetzner
// Cloud API by finding a region with available capacity, and bootstraps it as
// an external OpenDota parser (+ optional Steam API proxy) node via cloud-init.
//
// Usage:
//   HETZNER_TOKEN=... RETRIEVER_SECRET=... node dev/hetznerParser.ts
//   node dev/hetznerParser.ts --check   # check stock without creating a server
//
// Optional env vars:
//   CHECK_ONLY=0                # set to 1 (or pass --check) to only print available stock
//   SERVER_TYPES=""             # comma-separated preference list, e.g. "cx53,cax41,cx43,cax31"
//                               # (default: all non-deprecated cx/cax types sorted most powerful first, x86 preferred)
//   LOCATIONS=""                # comma-separated location preference list, e.g. "fsn1,nbg1,hel1,ash,hil,sin"
//                               # (default: all locations with availability)
//   IMAGE=docker-ce
//   SERVER_NAME=odota-parser-<timestamp>
//   PARSER_LABEL=role=odota-parser  # Hetzner label(s) to tag the node (comma-separated key=value)
//   SSH_KEYS=24736594            # comma-separated Hetzner SSH key names or IDs
//   SERVICE_REGISTRY_HOST=api.opendota.com
//   PROXY_PORT=80
//   ENABLE_PROXY=1              # set to 0 to run parser only

import fs from "node:fs";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const CHECK_ONLY =
  process.env.CHECK_ONLY === "1" ||
  process.argv.includes("--check") ||
  process.argv.includes("--dry-run");
const PREFERRED_TYPES = (
  process.env.SERVER_TYPES ||
  process.env.SERVER_TYPE ||
  ""
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const PREFERRED_LOCATIONS = (
  process.env.LOCATIONS ||
  process.env.LOCATION ||
  ""
)
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const IMAGE = process.env.IMAGE || "docker-ce";
const SERVER_NAME = process.env.SERVER_NAME || `odota-parser-${Date.now()}`;
const PARSER_LABEL = process.env.PARSER_LABEL || "role=odota-parser";
const LABELS: Record<string, string> = Object.fromEntries(
  PARSER_LABEL.split(",")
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
const PROXY_PORT = process.env.PROXY_PORT || "80";
const ENABLE_PROXY = process.env.ENABLE_PROXY !== "0";

const API_BASE = "https://api.hetzner.cloud/v1";
const HEADERS = {
  Authorization: `Bearer ${HETZNER_TOKEN}`,
  "Content-Type": "application/json",
};

type ServerTypeLocation = {
  id: number;
  name: string;
  available: boolean;
  recommended?: boolean;
  deprecation?: unknown | null;
};

type ServerType = {
  id: number;
  name: string;
  architecture: string;
  cores: number;
  memory: number;
  deprecated?: boolean;
  deprecation?: unknown | null;
  prices?: { price_monthly?: { net?: string } }[];
  locations: ServerTypeLocation[];
};

async function hetznerGet<T>(path: string): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, { headers: HEADERS });
  if (!resp.ok) {
    throw new Error(
      `Hetzner GET ${path} error (${resp.status}): ${await resp.text()}`,
    );
  }
  return resp.json();
}

const parserExternalB64 = fs
  .readFileSync(new URL("./parser_external.sh", import.meta.url))
  .toString("base64");
const proxyScriptB64 = fs
  .readFileSync(new URL("./proxy.sh", import.meta.url))
  .toString("base64");

const userData = `#!/bin/bash
set -euo pipefail
exec > >(tee /var/log/odota-parser-init.log) 2>&1

install -d -m 755 /usr/local/lib/odota
echo ${JSON.stringify(parserExternalB64)} | base64 -d >/usr/local/lib/odota/parser_external.sh
echo ${JSON.stringify(proxyScriptB64)} | base64 -d >/usr/local/lib/odota/proxy.sh
chmod 755 /usr/local/lib/odota/parser_external.sh /usr/local/lib/odota/proxy.sh

export SERVICE_REGISTRY_HOST=${JSON.stringify(SERVICE_REGISTRY_HOST)}
export RETRIEVER_SECRET=${JSON.stringify(RETRIEVER_SECRET)}
export PROXY_PORT=${JSON.stringify(PROXY_PORT)}
export ENABLE_PROXY=${JSON.stringify(ENABLE_PROXY ? "1" : "0")}

bash /usr/local/lib/odota/parser_external.sh
`;

const { server_types: allServerTypes } = await hetznerGet<{
  server_types: ServerType[];
}>("/server_types?per_page=100");

let matchingTypes = allServerTypes.filter((st) => {
  const name = st.name.toLowerCase();
  if (PREFERRED_TYPES.length) {
    return PREFERRED_TYPES.includes(name);
  }
  return !st.deprecated && !st.deprecation && /^(cx|cax)\d+$/.test(name);
});

if (PREFERRED_TYPES.length) {
  matchingTypes.sort(
    (a, b) =>
      PREFERRED_TYPES.indexOf(a.name.toLowerCase()) -
      PREFERRED_TYPES.indexOf(b.name.toLowerCase()),
  );
} else {
  matchingTypes.sort(
    (a, b) =>
      b.cores - a.cores ||
      b.memory - a.memory ||
      (a.architecture === "x86" ? 0 : 1) - (b.architecture === "x86" ? 0 : 1),
  );
}

if (CHECK_ONLY) {
  console.table(
    matchingTypes.map((st) => {
      const avail = (st.locations || [])
        .filter((loc) => loc.available && !loc.deprecation)
        .map((loc) => loc.name.toLowerCase())
        .filter(
          (loc) =>
            !PREFERRED_LOCATIONS.length || PREFERRED_LOCATIONS.includes(loc),
        );
      const eurMo = Number(st.prices?.[0]?.price_monthly?.net || 0);
      return {
        name: st.name,
        arch: st.architecture,
        cores: st.cores,
        ram_gb: st.memory,
        eur_mo: eurMo ? eurMo.toFixed(2) : "",
        eur_per_vcpu: eurMo ? (eurMo / st.cores).toFixed(2) : "",
        available: avail.join(", ") || "(none)",
      };
    }),
  );
  process.exit(0);
}

// Build ordered list of available (serverType, location) candidates
const candidates: { serverType: ServerType; location: string }[] = [];
const seen = new Set<string>();

for (const st of matchingTypes) {
  const availableLocations = (st.locations || [])
    .filter((loc) => loc.available && !loc.deprecation)
    .map((loc) => loc.name.toLowerCase());

  const orderedLocations = PREFERRED_LOCATIONS.length
    ? PREFERRED_LOCATIONS.filter((loc) => availableLocations.includes(loc))
    : availableLocations;

  for (const location of orderedLocations) {
    const key = `${st.name}:${location}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ serverType: st, location });
    }
  }
}

if (!candidates.length) {
  throw new Error(
    `No available CX/CAX instances found (types: ${PREFERRED_TYPES.join(",") || "any cx/cax"}, locations: ${PREFERRED_LOCATIONS.join(",") || "any"})`,
  );
}

console.log(
  "Found %s available candidate(s): %s",
  candidates.length,
  candidates.map((c) => `${c.serverType.name}@${c.location}`).join(", "),
);

for (const { serverType, location } of candidates) {
  console.log(
    "Attempting to create %s (%s [%s] in %s)...",
    SERVER_NAME,
    serverType.name,
    serverType.architecture,
    location,
  );
  const body: Record<string, any> = {
    name: SERVER_NAME,
    server_type: serverType.name,
    location,
    image: IMAGE,
    start_after_create: true,
    user_data: userData,
    labels: LABELS,
  };
  if (SSH_KEYS.length) {
    body.ssh_keys = SSH_KEYS;
  }

  const resp = await fetch(`${API_BASE}/servers`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text();
    console.warn(
      "Failed for %s@%s (%s): %s",
      serverType.name,
      location,
      resp.status,
      text,
    );
    continue;
  }

  const data: {
    server: {
      id: number;
      name: string;
      status: string;
      server_type?: { name?: string; architecture?: string };
      location?: { name?: string };
      datacenter?: { location?: { name?: string } };
      public_net?: { ipv4?: { ip?: string } };
    };
  } = await resp.json();

  const s = data.server;
  console.log("Created server:");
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
  console.log("Cloud-init log on host: /var/log/odota-parser-init.log");
  process.exit(0);
}

throw new Error("Exhausted all available CX/CAX candidates without creating a server");
