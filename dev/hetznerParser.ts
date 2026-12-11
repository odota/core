// Provisions a Hetzner Cloud CX (x86) or CAX (ARM64) instance via the Hetzner
// Cloud API by finding a region with available capacity, and bootstraps it as
// an external OpenDota parser (+ optional Steam API proxy) node via cloud-init.
//
// Usage:
//   HETZNER_TOKEN=... RETRIEVER_SECRET=... node dev/hetznerParser.ts
//   HETZNER_TOKEN=... RETRIEVER_SECRET=... COUNT=3 node dev/hetznerParser.ts
//   node dev/hetznerParser.ts --check   # check stock without creating a server
//   node dev/hetznerParser.ts --min-cores=8   # only consider server types with >= 8 vCPUs
//   node dev/hetznerParser.ts --count=3       # create up to 3 servers before exiting
//
// If no matching stock is available, the script waits and retries (default: every 15 minutes)
// until the requested number of servers has been created. Stop it with Ctrl-C.
//
// Optional env vars:
//   CHECK_ONLY=0                # set to 1 (or pass --check) to only print available stock
//   COUNT=1                     # number of servers to create before exiting (or pass --count=N,
//                               # SERVER_COUNT is accepted as an alias)
//   MIN_CORES=0                 # only consider server types with at least this many vCPUs (or pass --min-cores=N)
//                               # (applies on top of SERVER_TYPES, and to --check output)
//   RETRY_INTERVAL_MIN=15       # minutes to wait before retrying when no stock is available (0 = don't retry, fail instead;
//                               # with COUNT > 1, exits 0 with the servers created so far)
//   SERVER_TYPES=""             # comma-separated preference list, e.g. "cx53,cax41,cx43,cax31"
//                               # (default: all non-deprecated cx/cax types sorted most powerful first, x86 preferred)
//   LOCATIONS=""                # comma-separated location preference list, e.g. "fsn1,nbg1,hel1,ash,hil,sin"
//                               # (default: all locations with availability)
//   IMAGE=docker-ce
//   SERVER_NAME=odota-parser-<timestamp>  # base name; when COUNT > 1, "-1", "-2", ... is appended per server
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
const SERVER_NAME_BASE =
  process.env.SERVER_NAME || `odota-parser-${Date.now()}`;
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

// Value of --name=value or --name value, if present
function getArg(name: string): string | undefined {
  const idx = process.argv.findIndex(
    (a) => a === `--${name}` || a.startsWith(`--${name}=`),
  );
  if (idx === -1) {
    return undefined;
  }
  const arg = process.argv[idx];
  return arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : process.argv[idx + 1];
}

const MIN_CORES = Number(getArg("min-cores") ?? process.env.MIN_CORES ?? "0");
if (!Number.isInteger(MIN_CORES) || MIN_CORES < 0) {
  throw new Error("MIN_CORES / --min-cores must be a non-negative integer");
}
const COUNT = Number(
  getArg("count") ?? process.env.COUNT ?? process.env.SERVER_COUNT ?? "1",
);
if (!Number.isInteger(COUNT) || COUNT < 1) {
  throw new Error(
    "COUNT / SERVER_COUNT / --count must be a positive integer",
  );
}
const RETRY_INTERVAL_MIN = Number(process.env.RETRY_INTERVAL_MIN ?? "15");
if (!Number.isFinite(RETRY_INTERVAL_MIN) || RETRY_INTERVAL_MIN < 0) {
  throw new Error("RETRY_INTERVAL_MIN must be a non-negative number");
}
const RETRY_INTERVAL_MS = RETRY_INTERVAL_MIN * 60 * 1000;
// Hetzner API error codes that mean "no capacity right now" (worth retrying later)
const RETRYABLE_ERROR_CODES = [
  "resource_unavailable",
  "placement_error",
  "rate_limit_exceeded",
];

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

class HetznerApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function hetznerGet<T>(path: string): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, { headers: HEADERS });
  if (!resp.ok) {
    throw new HetznerApiError(
      `Hetzner GET ${path} error (${resp.status}): ${await resp.text()}`,
      resp.status,
    );
  }
  return resp.json();
}

// Errors from listing stock that are worth retrying (rate limit, 5xx, network failure)
function isTransientError(e: unknown): boolean {
  if (e instanceof HetznerApiError) {
    return e.status === 429 || e.status >= 500;
  }
  return e instanceof TypeError;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

type Candidate = { serverType: ServerType; location: string };

async function getMatchingTypes(): Promise<ServerType[]> {
  const { server_types: allServerTypes } = await hetznerGet<{
    server_types: ServerType[];
  }>("/server_types?per_page=100");

  const matchingTypes = allServerTypes.filter((st) => {
    const name = st.name.toLowerCase();
    if (st.cores < MIN_CORES) {
      return false;
    }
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
  return matchingTypes;
}

if (CHECK_ONLY) {
  const matchingTypes = await getMatchingTypes();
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
function buildCandidates(matchingTypes: ServerType[]): Candidate[] {
  const candidates: Candidate[] = [];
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
  return candidates;
}

/**
 * Try to create up to `needed` servers from the candidates in order, reusing
 * the most preferred candidate for consecutive servers until it fails, then
 * falling through to the next candidate.
 * @param createdBefore - servers already created in earlier rounds (used for
 *   unique names and progress logging across retry rounds)
 * @returns created: how many servers were created this round. retryable:
 *   whether at least one failure looked like a capacity problem (so trying
 *   again later may succeed).
 */
async function attemptCreate(
  candidates: Candidate[],
  needed: number,
  createdBefore: number,
): Promise<{ created: number; retryable: boolean }> {
  let created = 0;
  let retryable = false;
  for (const { serverType, location } of candidates) {
    while (created < needed) {
      // Later servers in the same run need distinct names; failed attempts
      // reuse the next server's name until one succeeds.
      const serverName =
        COUNT > 1
          ? `${SERVER_NAME_BASE}-${createdBefore + created + 1}`
          : SERVER_NAME_BASE;
      console.log(
        "Attempting to create %s (%s [%s] in %s) [%s/%s]...",
        serverName,
        serverType.name,
        serverType.architecture,
        location,
        createdBefore + created + 1,
        COUNT,
      );
      const body: Record<string, any> = {
        name: serverName,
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

      try {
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
          let code = "";
          try {
            code = JSON.parse(text)?.error?.code ?? "";
          } catch {}
          if (RETRYABLE_ERROR_CODES.includes(code) || resp.status === 429) {
            retryable = true;
          }
          break; // fall through to the next candidate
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
        console.log(
          "  Location:",
          s.location?.name ?? s.datacenter?.location?.name,
        );
        console.log("  IPv4:    ", s.public_net?.ipv4?.ip);
        console.log("  Status:  ", s.status);
        console.log("  Labels:  ", JSON.stringify(LABELS));
        console.log("Cloud-init log on host: /var/log/odota-parser-init.log");
        created++;
      } catch (e) {
        // e.g. a network failure creating this candidate; don't lose the
        // servers already created this round, move on to the next candidate
        console.warn(
          "Failed for %s@%s: %s",
          serverType.name,
          location,
          e instanceof Error ? e.message : e,
        );
        if (isTransientError(e)) {
          retryable = true;
        }
        break;
      }
    }
    if (created >= needed) {
      break;
    }
  }
  return { created, retryable };
}

const filterDescription = `types: ${PREFERRED_TYPES.join(",") || "any cx/cax"}, locations: ${PREFERRED_LOCATIONS.join(",") || "any"}, min cores: ${MIN_CORES}`;

// Keep trying until COUNT servers are created (or retries are disabled / a
// non-retryable error occurs). Servers created in earlier rounds count
// towards COUNT across retries.
let createdTotal = 0;
while (true) {
  let reason: string;
  try {
    const candidates = buildCandidates(await getMatchingTypes());
    if (!candidates.length) {
      reason = `No available CX/CAX instances found (${filterDescription})`;
    } else {
      console.log(
        "Found %s available candidate(s): %s",
        candidates.length,
        candidates.map((c) => `${c.serverType.name}@${c.location}`).join(", "),
      );
      const result = await attemptCreate(
        candidates,
        COUNT - createdTotal,
        createdTotal,
      );
      createdTotal += result.created;
      if (createdTotal >= COUNT) {
        console.log("Created %s/%s server(s). Done.", createdTotal, COUNT);
        process.exit(0);
      }
      if (!result.retryable) {
        throw new Error(
          `Exhausted all available CX/CAX candidates after creating ${createdTotal}/${COUNT} server(s) (no capacity-related errors, not retrying)`,
        );
      }
      reason = "Capacity ran out while creating the server";
    }
  } catch (e) {
    if (!isTransientError(e)) {
      throw e;
    }
    if (!RETRY_INTERVAL_MS && !createdTotal) {
      throw e;
    }
    // With retries disabled but some servers already created, fall through
    // to exit 0 with the partial count below instead of throwing.
    reason = `Transient API error: ${e instanceof Error ? e.message : e}`;
  }

  if (!RETRY_INTERVAL_MS) {
    if (createdTotal > 0) {
      console.log(
        "Created %s/%s server(s); %s and retries are disabled, exiting with partial count.",
        createdTotal,
        COUNT,
        reason,
      );
      process.exit(0);
    }
    throw new Error(reason);
  }
  const next = new Date(Date.now() + RETRY_INTERVAL_MS);
  console.log(
    "[%s] %s. Created %s/%s server(s). Retrying in %s min (at %s)...",
    new Date().toISOString(),
    reason,
    createdTotal,
    COUNT,
    RETRY_INTERVAL_MIN,
    next.toISOString(),
  );
  await sleep(RETRY_INTERVAL_MS);
}