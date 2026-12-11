// Rebalances the Hetzner Cloud parser pool (servers matching PARSER_LABEL) to
// exact target counts per server type (e.g. "cx23:7,cax11:7" or "cx23:10").
// Creates missing nodes via dev/hetznerParser.ts, waits for healthchecks before
// trimming excess nodes (zero capacity drop), and polls every INTERVAL_SEC
// until all targets are reached.
//
// Usage:
//   TARGETS="cx23:7,cax11:7" node dev/hetznerParserPool.ts
//   TARGETS="cx23:10" node dev/hetznerParserPool.ts
//
// Optional env vars:
//   TARGETS=""                      # required: comma-separated "<type>:<count>" pairs
//   PARSER_LABEL=role=odota-parser  # Hetzner label selector for parser nodes
//   INTERVAL_SEC=1800               # poll interval in seconds when out of stock (default: 30 min)
//   HEALTH_TIMEOUT_SEC=180          # seconds to wait for new node healthz before moving on
//   ENABLE_PROXY=1                  # set to 0 to skip :80/healthz check
//   PROXY_PORT=80
//   ONCE=0                          # set to 1 to run one pass and exit instead of polling
//   DRY_RUN=0                       # set to 1 to print planned actions without modifying servers

import { execFileSync } from "node:child_process";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const RAW_TARGETS = process.env.TARGETS || "";
if (!RAW_TARGETS) {
  throw new Error(
    'TARGETS is required, e.g. TARGETS="cx23:7,cax11:7" node dev/hetznerParserPool.ts',
  );
}

const TARGETS = new Map<string, number>();
for (const entry of RAW_TARGETS.split(",")
  .map((s) => s.trim())
  .filter(Boolean)) {
  const [rawType, rawCount] = entry.split(":");
  const type = rawType?.trim().toLowerCase();
  const count = Number(rawCount);
  if (!type || !Number.isInteger(count) || count < 0) {
    throw new Error(`Invalid target "${entry}" (expected "<type>:<non-negative-int>")`);
  }
  TARGETS.set(type, count);
}

const PARSER_LABEL = process.env.PARSER_LABEL || "role=odota-parser";
const INTERVAL_SEC = Math.max(10, Number(process.env.INTERVAL_SEC || "1800"));
const HEALTH_TIMEOUT_SEC = Math.max(
  30,
  Number(process.env.HEALTH_TIMEOUT_SEC || "180"),
);
const ENABLE_PROXY = process.env.ENABLE_PROXY !== "0";
const PROXY_PORT = process.env.PROXY_PORT || "80";
const ONCE = process.env.ONCE === "1";
const DRY_RUN = process.env.DRY_RUN === "1";

const API_BASE = "https://api.hetzner.cloud/v1";
const HEADERS = {
  Authorization: `Bearer ${HETZNER_TOKEN}`,
  "Content-Type": "application/json",
};

type HetznerServer = {
  id: number;
  name: string;
  status: string;
  server_type?: { name?: string; cores?: number };
  location?: { name?: string };
  datacenter?: { location?: { name?: string } };
  public_net?: { ipv4?: { ip?: string } };
};

async function listParsers(): Promise<HetznerServer[]> {
  const servers: HetznerServer[] = [];
  let page: number | null = 1;
  while (page !== null) {
    const resp = await fetch(
      `${API_BASE}/servers?label_selector=${encodeURIComponent(PARSER_LABEL)}&per_page=50&page=${page}`,
      { headers: HEADERS },
    );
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

function groupByType(servers: HetznerServer[]): Map<string, HetznerServer[]> {
  const grouped = new Map<string, HetznerServer[]>();
  for (const s of servers) {
    const type = (s.server_type?.name || "unknown").toLowerCase();
    const list = grouped.get(type) ?? [];
    list.push(s);
    grouped.set(type, list);
  }
  return grouped;
}

async function waitHealthy(ip: string): Promise<boolean> {
  const deadline = Date.now() + HEALTH_TIMEOUT_SEC * 1000;
  while (Date.now() < deadline) {
    try {
      const checks = [
        fetch(`http://${ip}:5600/healthz`, {
          signal: AbortSignal.timeout(4000),
        }),
      ];
      if (ENABLE_PROXY) {
        checks.push(
          fetch(`http://${ip}:${PROXY_PORT}/healthz`, {
            signal: AbortSignal.timeout(4000),
          }),
        );
      }
      const results = await Promise.all(checks);
      if (results.every((r) => r.ok)) {
        return true;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return false;
}

async function deleteServer(server: HetznerServer): Promise<void> {
  const ip = server.public_net?.ipv4?.ip ?? "none";
  const type = server.server_type?.name ?? "unknown";
  if (DRY_RUN) {
    console.log("[dry-run] Would delete %s %s (%s)", type, server.id, ip);
    return;
  }
  const resp = await fetch(`${API_BASE}/servers/${server.id}`, {
    method: "DELETE",
    headers: HEADERS,
  });
  console.log(
    "[%s] Deleted excess %s %s (%s): HTTP %s",
    new Date().toISOString(),
    type,
    server.id,
    ip,
    resp.status,
  );
}

function findExcessServer(
  grouped: Map<string, HetznerServer[]>,
): HetznerServer | null {
  for (const [type, list] of grouped.entries()) {
    const target = TARGETS.get(type) ?? 0;
    if (list.length > target) {
      return list[0];
    }
  }
  return null;
}

function isBalanced(grouped: Map<string, HetznerServer[]>): boolean {
  const allTypes = new Set([...TARGETS.keys(), ...grouped.keys()]);
  for (const type of allTypes) {
    const current = grouped.get(type)?.length ?? 0;
    const target = TARGETS.get(type) ?? 0;
    if (current !== target) {
      return false;
    }
  }
  return true;
}

function formatSummary(grouped: Map<string, HetznerServer[]>): string {
  const allTypes = Array.from(
    new Set([...TARGETS.keys(), ...grouped.keys()]),
  ).sort();
  return allTypes
    .map((t) => `${t}=${grouped.get(t)?.length ?? 0}/${TARGETS.get(t) ?? 0}`)
    .join(", ");
}

async function runTick(): Promise<boolean> {
  // 1. Scale up any deficit types (and trim 1 excess node after each healthy creation)
  for (const [type, target] of TARGETS.entries()) {
    while (true) {
      const grouped = groupByType(await listParsers());
      const current = grouped.get(type)?.length ?? 0;
      if (current >= target) {
        break;
      }
      if (DRY_RUN) {
        console.log(
          "[dry-run] Would create %s (%s/%s)",
          type,
          current + 1,
          target,
        );
        break;
      }

      let out: string;
      try {
        out = execFileSync("node", ["dev/hetznerParser.ts"], {
          encoding: "utf8",
          env: {
            ...process.env,
            SERVER_TYPES: type,
            PARSER_LABEL,
            // hetznerParser.ts creates COUNT servers per invocation; the
            // pool creates and health-checks nodes one at a time
            COUNT: "1",
            SERVER_COUNT: "1",
          },
        });
      } catch {
        console.log(
          "[%s] No %s stock available (%s)",
          new Date().toISOString(),
          type,
          formatSummary(grouped),
        );
        break;
      }

      const id = out.match(/ID:\s+(\d+)/)?.[1];
      const ip = out.match(/IPv4:\s+(\S+)/)?.[1];
      console.log(
        "[%s] Created %s id=%s ip=%s; waiting for healthz...",
        new Date().toISOString(),
        type,
        id,
        ip,
      );
      if (!ip || !(await waitHealthy(ip))) {
        console.error(
          "[%s] %s %s (%s) did not become healthy within %ss; skipping further creates for %s this tick",
          new Date().toISOString(),
          type,
          id,
          ip,
          HEALTH_TIMEOUT_SEC,
          type,
        );
        break;
      }
      console.log(
        "[%s] %s %s (%s) HEALTHY!",
        new Date().toISOString(),
        type,
        id,
        ip,
      );

      // Trim 1 excess node of another type now that this replacement is healthy
      const refreshed = groupByType(await listParsers());
      const excess = findExcessServer(refreshed);
      if (excess) {
        await deleteServer(excess);
      }
    }
  }

  // 2. If no deficits remain, trim any remaining excess nodes down to target
  let grouped = groupByType(await listParsers());
  const hasDeficit = Array.from(TARGETS.entries()).some(
    ([type, target]) => (grouped.get(type)?.length ?? 0) < target,
  );
  if (!hasDeficit) {
    while (true) {
      const excess = findExcessServer(grouped);
      if (!excess) {
        break;
      }
      await deleteServer(excess);
      if (DRY_RUN) {
        break;
      }
      grouped = groupByType(await listParsers());
    }
  }

  const balanced = isBalanced(grouped);
  console.log(
    "[%s] Pool status: %s%s",
    new Date().toISOString(),
    formatSummary(grouped),
    balanced ? " [TARGET REACHED]" : "",
  );
  if (balanced) {
    for (const [type, list] of grouped.entries()) {
      console.log(
        "  %s (%s): %s",
        type,
        list.length,
        list.map((s) => `${s.id}@${s.public_net?.ipv4?.ip ?? "none"}`).join(", "),
      );
    }
  }
  return balanced;
}

console.log(
  "Hetzner parser pool rebalancer starting: targets=%s, interval=%ss, label=%s",
  RAW_TARGETS,
  INTERVAL_SEC,
  PARSER_LABEL,
);

while (true) {
  try {
    const done = await runTick();
    if (done || ONCE || DRY_RUN) {
      process.exit(0);
    }
  } catch (err) {
    console.error(
      "[%s] Tick error:",
      new Date().toISOString(),
      err instanceof Error ? err.message : String(err),
    );
    if (ONCE) {
      process.exit(1);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_SEC * 1000));
}
