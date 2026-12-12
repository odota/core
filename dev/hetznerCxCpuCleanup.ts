// Lists CX servers (server types matching cxNN) in Hetzner Cloud, checks
// each server's physical CPU manufacturer via the parser's /stats endpoint
// (cpu_manufacturer; the Hetzner API does not expose the physical CPU), and
// deletes the Intel ones. Only a positively identified Intel manufacturer
// deletes: AMD servers and servers whose CPU cannot be verified via /stats
// (timeout, pre-/stats parser build, or a CX server not running the parser)
// are kept. Run with DRY_RUN=1 first to only report what would be deleted.
//
// Usage:
//   node dev/hetznerCxCpuCleanup.ts
//   DRY_RUN=1 node dev/hetznerCxCpuCleanup.ts
//   SERVER_TYPES=cx23,cx43 node dev/hetznerCxCpuCleanup.ts
//   LABEL_SELECTOR=role=odota-parser node dev/hetznerCxCpuCleanup.ts
//
// Optional env vars:
//   DRY_RUN=0                     # set to 1 to report Intel servers without deleting them
//   SERVER_TYPES=""               # comma-separated CX types to inspect (default: all cxNN types)
//   LABEL_SELECTOR=""             # Hetzner label selector (default: all servers in the account)
//   PARSER_PORT=5600              # port of the parser's /stats endpoint
//   STATS_TIMEOUT_SEC=60          # per-server seconds to wait for /stats to answer before keeping that server (kept)

import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const DRY_RUN = process.env.DRY_RUN === "1";
const SERVER_TYPES = (process.env.SERVER_TYPES || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const LABEL_SELECTOR = process.env.LABEL_SELECTOR || "";
const PARSER_PORT = process.env.PARSER_PORT || "5600";
const STATS_TIMEOUT_SEC = Number(process.env.STATS_TIMEOUT_SEC ?? "60");
if (!Number.isFinite(STATS_TIMEOUT_SEC) || STATS_TIMEOUT_SEC <= 0) {
  throw new Error("STATS_TIMEOUT_SEC must be a positive number");
}
const STATS_TIMEOUT_MS = STATS_TIMEOUT_SEC * 1000;

const API_BASE = "https://api.hetzner.cloud/v1";
const HEADERS = {
  Authorization: `Bearer ${HETZNER_TOKEN}`,
  "Content-Type": "application/json",
};

type HetznerServer = {
  id: number;
  name: string;
  status: string;
  server_type?: { name?: string };
  labels?: Record<string, string>;
  public_net?: { ipv4?: { ip?: string } };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function listServers(): Promise<HetznerServer[]> {
  const servers: HetznerServer[] = [];
  let page: number | null = 1;
  while (page !== null) {
    const qs = new URLSearchParams({
      per_page: "50",
      page: String(page),
    });
    if (LABEL_SELECTOR) {
      qs.set("label_selector", LABEL_SELECTOR);
    }
    const resp = await fetch(`${API_BASE}/servers?${qs}`, { headers: HEADERS });
    if (!resp.ok) {
      throw new Error(
        `Hetzner GET /servers error (${resp.status}): ${await resp.text()}`,
      );
    }
    const data: {
      servers: HetznerServer[];
      meta?: { pagination?: { next_page: number | null } };
    } = await resp.json();
    servers.push(...data.servers);
    page = data.meta?.pagination?.next_page ?? null;
  }
  return servers;
}

async function deleteServer(server: HetznerServer): Promise<void> {
  const resp = await fetch(`${API_BASE}/servers/${server.id}`, {
    method: "DELETE",
    headers: HEADERS,
  });
  if (!resp.ok) {
    throw new Error(
      `Hetzner DELETE /servers/${server.id} error (${resp.status}): ${await resp.text()}`,
    );
  }
}

// The parser already maps x86 CPUID vendor IDs to display names, but handle
// raw IDs here too in case a build reports them.
function normalizeCpuManufacturer(raw: string): string {
  switch (raw) {
    case "GenuineIntel":
      return "Intel";
    case "AuthenticAMD":
      return "AMD";
    case "CentaurHauls":
      return "VIA";
    case "HygonGenuine":
      return "Hygon";
    case "ARM":
    case "0x41":
      return "ARM";
    default:
      return raw || "unknown";
  }
}

type CpuInfo = {
  manufacturer: string;
  vendor: string;
  instanceType: string;
};

async function fetchCpuInfoOnce(ip: string, timeoutMs: number): Promise<CpuInfo> {
  let resp: Response;
  try {
    resp = await fetch(`http://${ip}:${PARSER_PORT}/stats`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(
      err instanceof Error && err.name === "TimeoutError"
        ? `GET /stats to ${ip} timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    );
  }
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `GET /stats error (${resp.status}): ${text.trim().slice(0, 200)}`,
    );
  }
  if (!text.trim()) {
    // Parser builds predating /stats route every path to the parse handler,
    // which answers 200 with an empty body.
    throw new Error(
      "GET /stats returned an empty response (parser build may predate /stats)",
    );
  }
  let data: { cpu_manufacturer?: unknown; instance_type?: unknown };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    throw new Error(
      `GET /stats returned a non-JSON response: ${text.trim().replace(/\s+/g, " ").slice(0, 80)}`,
    );
  }
  const vendor =
    typeof data?.cpu_manufacturer === "string" ? data.cpu_manufacturer.trim() : "";
  if (!vendor) {
    throw new Error("GET /stats response is missing cpu_manufacturer");
  }
  return {
    manufacturer: normalizeCpuManufacturer(vendor),
    vendor,
    instanceType:
      typeof data?.instance_type === "string" ? data.instance_type.trim() : "",
  };
}

async function getCpuInfo(ip: string): Promise<CpuInfo> {
  const deadline = Date.now() + STATS_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await fetchCpuInfoOnce(
        ip,
        Math.min(15000, Math.max(1, deadline - Date.now())),
      );
    } catch (e) {
      lastError = e;
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        await sleep(Math.min(5000, remainingMs));
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`could not fetch /stats from ${ip} within ${STATS_TIMEOUT_SEC}s`);
}

const servers = await listServers();
const cxServers = servers
  .filter((s) => {
    const type = (s.server_type?.name || "").toLowerCase();
    return (
      /^cx\d+$/.test(type) &&
      (!SERVER_TYPES.length || SERVER_TYPES.includes(type))
    );
  })
  .sort((a, b) => a.name.localeCompare(b.name));

console.log(
  "Found %s/%s server(s) matching CX types %s%s",
  cxServers.length,
  servers.length,
  SERVER_TYPES.join(",") || "cxNN (all)",
  LABEL_SELECTOR ? ` with label selector ${LABEL_SELECTOR}` : "",
);
if (DRY_RUN) {
  console.log("DRY_RUN=1: Intel servers will be reported, not deleted");
}

let amdKept = 0;
let intelDeleted = 0;
let intelWouldDelete = 0;
let deleteErrors = 0;
let skipped = 0;

for (const server of cxServers) {
  const type = server.server_type?.name ?? "unknown";
  const ip = server.public_net?.ipv4?.ip;
  console.log(
    "\nChecking %s (%s, id=%s, status=%s, ip=%s)...",
    server.name,
    type,
    server.id,
    server.status,
    ip ?? "none",
  );
  if (!ip) {
    console.warn("  No public IPv4; skipping check, keeping server");
    skipped++;
    continue;
  }

  let cpu: CpuInfo;
  try {
    cpu = await getCpuInfo(ip);
  } catch (e) {
    console.warn(
      "  Could not verify CPU via /stats from %s within %ss (%s); keeping server",
      ip,
      STATS_TIMEOUT_SEC,
      e instanceof Error ? e.message : e,
    );
    skipped++;
    continue;
  }

  const detail = cpu.instanceType ? ` (${cpu.instanceType})` : "";
  if (cpu.manufacturer === "AMD") {
    console.log("  AMD%s — keeping", detail);
    amdKept++;
  } else if (cpu.manufacturer === "Intel") {
    if (DRY_RUN) {
      console.warn("  Intel%s — would delete (DRY_RUN=1)", detail);
      intelWouldDelete++;
    } else {
      console.warn("  Intel%s — deleting", detail);
      try {
        await deleteServer(server);
        console.log("  Deleted %s %s (%s)", type, server.id, ip);
        intelDeleted++;
      } catch (e) {
        console.warn(
          "  Failed to delete %s %s: %s",
          type,
          server.id,
          e instanceof Error ? e.message : e,
        );
        deleteErrors++;
      }
    }
  } else {
    console.warn(
      "  Unknown CPU manufacturer '%s'%s — keeping server",
      cpu.vendor,
      detail,
    );
    skipped++;
  }
}

console.log("\nSummary: %s CX server(s) inspected", cxServers.length);
console.log("  AMD kept:            %s", amdKept);
if (DRY_RUN) {
  console.log("  Intel would-delete:  %s", intelWouldDelete);
} else {
  console.log("  Intel deleted:       %s", intelDeleted);
}
if (deleteErrors) {
  console.log("  Intel delete failed: %s", deleteErrors);
}
console.log("  Skipped/unverified (kept): %s", skipped);
if (DRY_RUN) {
  console.log("DRY_RUN=1: no servers were deleted");
}
