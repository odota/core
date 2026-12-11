// Provisions a Hetzner Cloud CX (x86) or CAX (ARM64) instance via the Hetzner
// Cloud API by finding a region with available capacity, and bootstraps it as
// an external OpenDota parser (+ optional Steam API proxy) node via cloud-init.
//
// Usage:
//   HETZNER_TOKEN=... RETRIEVER_SECRET=... node dev/hetznerParser.ts
//   node dev/hetznerParser.ts --check   # check stock without creating a server
//   node dev/hetznerParser.ts --min-cores=8   # only consider server types with >= 8 vCPUs
//
// By default, if no matching stock is available the script fails immediately
// instead of retrying; set RETRY_INTERVAL_MIN to wait and retry (every N
// minutes) until a server is created. Stop a retrying run with Ctrl-C.
//
// Optional env vars:
//   CHECK_ONLY=0                # set to 1 (or pass --check) to only print available stock
//   MIN_CORES=0                 # only consider server types with at least this many vCPUs (or pass --min-cores=N)
//                               # (applies on top of SERVER_TYPES, and to --check output)
//   RETRY_INTERVAL_MIN=0        # minutes to wait before retrying when no stock is available (0 = don't retry, fail instead; the default)
//   CHECK_CX_CPU=0              # set to 1 to SSH into a newly created CX server after creation and log its CPU vendor
//                               # (AMD vs Intel); the server is kept either way. CHECK_CX23_CPU/CX23_REQUIRE_AMD=1 are aliases
//   CPU_CHECK_TIMEOUT_SEC=180   # seconds to wait for SSH when CHECK_CX_CPU=1 (0 = skip waiting)
//   SERVER_TYPES=""             # comma-separated preference list, e.g. "cx53,cax41,cx43,cax31"
//                               # (default: all non-deprecated cx/cax types sorted most powerful first, x86 preferred)
//   LOCATIONS=""                # comma-separated location preference list, e.g. "fsn1,nbg1,hel1,ash,hil,sin"
//                               # (default: all locations with availability)
//   IMAGE=docker-ce             # default image for all server types except cpx02 (see CPX02_IMAGE)
//   CPX02_IMAGE=467870583       # image for cpx02 servers (Ubuntu 24.04 + Docker snapshot, 20GB disk;
//                               # docker-ce needs 40GB and does not fit cpx02). Ignored if IMAGE is set explicitly
//   SERVER_NAME=odota-parser-<timestamp>
//   PARSER_LABEL=role=odota-parser  # Hetzner label(s) to tag the node (comma-separated key=value)
//   SSH_KEYS=24736594            # comma-separated Hetzner SSH key names or IDs
//   SERVICE_REGISTRY_HOST=api.opendota.com
//   PROXY_PORT=80
//   ENABLE_PROXY=1              # set to 0 to run parser only

import { spawn } from "node:child_process";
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
const IMAGE_IS_EXPLICIT = Boolean(process.env.IMAGE);
// docker-ce has a 40GB disk_size and cannot be used on cpx02 (20GB disk), so
// cpx02 servers use our Ubuntu 24.04 + Docker snapshot image (20GB) instead
// unless IMAGE was set explicitly. Referenced by ID (custom snapshots are
// unnamed in the Hetzner API); CPX02_IMAGE may override it.
const CPX02_IMAGE: string | number = (() => {
  const raw = process.env.CPX02_IMAGE || "467870583";
  return /^\d+$/.test(raw) ? Number(raw) : raw;
})();

function imageForServerType(serverTypeName: string): string | number {
  if (serverTypeName.toLowerCase() === "cpx02" && !IMAGE_IS_EXPLICIT) {
    return CPX02_IMAGE;
  }
  return IMAGE;
}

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
const RETRY_INTERVAL_MIN = Number(process.env.RETRY_INTERVAL_MIN ?? "0");
if (!Number.isFinite(RETRY_INTERVAL_MIN) || RETRY_INTERVAL_MIN < 0) {
  throw new Error("RETRY_INTERVAL_MIN must be a non-negative number");
}
const RETRY_INTERVAL_MS = RETRY_INTERVAL_MIN * 60 * 1000;
const CHECK_CX_CPU =
  process.env.CHECK_CX_CPU === "1" ||
  process.env.CHECK_CX23_CPU === "1" ||
  process.env.CX23_REQUIRE_AMD === "1";
const CPU_CHECK_TIMEOUT_SEC = Number(
  process.env.CPU_CHECK_TIMEOUT_SEC ?? "180",
);
if (!Number.isFinite(CPU_CHECK_TIMEOUT_SEC) || CPU_CHECK_TIMEOUT_SEC < 0) {
  throw new Error("CPU_CHECK_TIMEOUT_SEC must be a non-negative number");
}
const CPU_CHECK_TIMEOUT_MS = CPU_CHECK_TIMEOUT_SEC * 1000;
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

function runSsh(ip: string, command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=10",
        `root@${ip}`,
        command,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`ssh to ${ip} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || `ssh exited with code ${code}`));
      }
    });
  });
}

/**
 * SSH into a newly created server and log its CPU vendor/model. The Hetzner
 * API does not expose the physical CPU, so this reads /proc/cpuinfo in the
 * guest. Informational only: the server is kept whatever the outcome.
 */
async function checkCxCpu(
  serverTypeName: string,
  ip: string | undefined,
): Promise<void> {
  const label = `${serverTypeName} CPU check`;
  if (!ip) {
    console.warn("%s: no public IPv4 known; skipping check", label);
    return;
  }
  if (!SSH_KEYS.length) {
    console.warn(
      "%s: no SSH keys were configured for this server; skipping check",
      label,
    );
    return;
  }
  const deadline = Date.now() + CPU_CHECK_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const out = await runSsh(
        ip,
        "grep -m1 '^vendor_id' /proc/cpuinfo; grep -m1 'model name' /proc/cpuinfo",
        15000,
      );
      const vendor = out.match(/vendor_id\s*:\s*(\S+)/)?.[1] ?? "";
      const model = out.match(/model name\s*:\s*(.+)/)?.[1]?.trim() ?? "";
      const detail = model ? ` — ${model}` : "";
      if (vendor === "AuthenticAMD") {
        console.log("%s: AMD (%s)%s", label, vendor, detail);
      } else if (vendor === "GenuineIntel") {
        console.warn(
          "%s: Intel (%s)%s — not AMD; keeping server",
          label,
          vendor,
          detail,
        );
      } else {
        console.warn(
          "%s: unknown CPU vendor '%s'%s; keeping server",
          label,
          vendor,
          detail,
        );
      }
      return;
    } catch (e) {
      lastError = e;
      await sleep(5000);
    }
  }
  console.warn(
    "%s: could not SSH to %s within %ss (%s); keeping server",
    label,
    ip,
    CPU_CHECK_TIMEOUT_SEC,
    lastError instanceof Error ? lastError.message : lastError,
  );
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
 * Try to create a server from each candidate in order.
 * @returns created: whether a server was created. retryable: whether at least one
 * failure looked like a capacity problem (so trying again later may succeed).
 */
async function attemptCreate(
  candidates: Candidate[],
): Promise<{ created: boolean; retryable: boolean }> {
  let retryable = false;
  for (const { serverType, location } of candidates) {
    const image = imageForServerType(serverType.name);
    console.log(
      "Attempting to create %s (%s [%s] in %s, image %s)...",
      SERVER_NAME,
      serverType.name,
      serverType.architecture,
      location,
      image,
    );
    const body: Record<string, any> = {
      name: SERVER_NAME,
      server_type: serverType.name,
      location,
      image,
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
      let code = "";
      try {
        code = JSON.parse(text)?.error?.code ?? "";
      } catch {}
      if (RETRYABLE_ERROR_CODES.includes(code) || resp.status === 429) {
        retryable = true;
      }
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
    if (CHECK_CX_CPU && /^cx\d+$/i.test(serverType.name)) {
      await checkCxCpu(serverType.name, s.public_net?.ipv4?.ip);
    }
    return { created: true, retryable };
  }
  return { created: false, retryable };
}

const filterDescription = `types: ${PREFERRED_TYPES.join(",") || "any cx/cax"}, locations: ${PREFERRED_LOCATIONS.join(",") || "any"}, min cores: ${MIN_CORES}`;

// Keep trying until a server is created (or retries are disabled / a non-retryable error occurs)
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
      const result = await attemptCreate(candidates);
      if (result.created) {
        process.exit(0);
      }
      if (!result.retryable) {
        throw new Error(
          "Exhausted all available CX/CAX candidates without creating a server (no capacity-related errors, not retrying)",
        );
      }
      reason = "Capacity ran out while creating the server";
    }
  } catch (e) {
    if (!RETRY_INTERVAL_MS || !isTransientError(e)) {
      throw e;
    }
    reason = `Transient API error: ${e instanceof Error ? e.message : e}`;
  }

  if (!RETRY_INTERVAL_MS) {
    throw new Error(reason);
  }
  const next = new Date(Date.now() + RETRY_INTERVAL_MS);
  console.log(
    "[%s] %s. Retrying in %s min (at %s)...",
    new Date().toISOString(),
    reason,
    RETRY_INTERVAL_MIN,
    next.toISOString(),
  );
  await sleep(RETRY_INTERVAL_MS);
}