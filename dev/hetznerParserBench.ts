// Measures real-world production parse throughput and latency across all
// Hetzner Cloud parser nodes (matching PARSER_LABEL), grouped by server type
// (e.g. cx23 vs cax11), using each parser's `/stats` HTTP endpoint instead of
// SSH-ing into the nodes and scraping container logs.
//
// The endpoint does not expose an arbitrary lookback window, per-parse
// timings, or system load: `parses_per_minute` is the parser's own
// trailing-60-minute rate (or since startup if it has been up for less than
// that), while the p50 parse/download times are lifetime estimators over all
// samples since startup. The tables below keep those semantics explicit.
//
// Usage:
//   node dev/hetznerParserBench.ts
//
// Optional env vars:
//   PARSER_LABEL=role=odota-parser  # Hetzner label selector for parser nodes
//   PARSER_PORT=5600                # port of the parser's /stats endpoint
//   STATS_TIMEOUT_MS=30000          # per-node /stats request timeout

import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const PARSER_LABEL = process.env.PARSER_LABEL || "role=odota-parser";
const PARSER_PORT = process.env.PARSER_PORT || "5600";
const STATS_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.STATS_TIMEOUT_MS || "30000");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30000;
})();

const API_BASE = "https://api.hetzner.cloud/v1";
const HEADERS = {
  Authorization: `Bearer ${HETZNER_TOKEN}`,
  "Content-Type": "application/json",
};

type HetznerServer = {
  id: number;
  name: string;
  status: string;
  server_type?: {
    name?: string;
    cores?: number;
    prices?: { location?: string; price_monthly?: { net?: string } }[];
  };
  location?: { name?: string };
  datacenter?: { location?: { name?: string } };
  public_net?: { ipv4?: { ip?: string } };
};

// Response of odota/parser-haste's GET /stats endpoint. The p50 fields are null
// until the first successful parse/download has been sampled.
type ParserStats = {
  instance_type?: string;
  cpu_manufacturer?: string;
  uptime_seconds?: number;
  total_parses?: number;
  parses_per_minute?: number;
  p50_parse_time_ms?: number | null;
  p50_download_time_ms?: number | null;
  download_timeouts?: number;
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

async function fetchParserStats(ip: string): Promise<ParserStats> {
  let resp: Response;
  try {
    resp = await fetch(`http://${ip}:${PARSER_PORT}/stats`, {
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      err instanceof Error && err.name === "TimeoutError"
        ? `GET /stats timed out after ${STATS_TIMEOUT_MS}ms`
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
  let data: ParserStats;
  try {
    data = JSON.parse(text) as ParserStats;
  } catch {
    throw new Error(
      `GET /stats returned a non-JSON response: ${text.trim().replace(/\s+/g, " ").slice(0, 80)}`,
    );
  }
  if (
    typeof data?.parses_per_minute !== "number" ||
    !Number.isFinite(data.parses_per_minute) ||
    typeof data?.total_parses !== "number" ||
    !Number.isFinite(data.total_parses)
  ) {
    throw new Error(
      "GET /stats response is missing numeric parses_per_minute/total_parses",
    );
  }
  return data;
}

function percentile(arr: number[], p: number): number {
  if (!arr.length) {
    return 0;
  }
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// The parser already maps x86 CPUID vendor IDs to display names, but handle
// raw IDs here too in case a build reports them. On aarch64 the parser's
// /proc/cpuinfo detection finds no vendor/model name and reports "unknown";
// its instance_type ("aarch64-<n>c") still identifies those nodes as ARM.
function normalizeCpuManufacturer(raw: unknown, instanceType: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  switch (value) {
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
      if (
        (!value || value === "unknown") &&
        typeof instanceType === "string" &&
        /^(aarch64|arm64)/i.test(instanceType.trim())
      ) {
        return "ARM";
      }
      return value || "unknown";
  }
}

function serverMonthlyEur(s: HetznerServer): number {
  const loc = s.location?.name ?? s.datacenter?.location?.name;
  const prices = s.server_type?.prices || [];
  const match = prices.find((p) => p.location === loc) ?? prices[0];
  return Number(match?.price_monthly?.net || 0);
}

const servers = await listParsers();
if (!servers.length) {
  console.log("No servers found matching label selector: %s", PARSER_LABEL);
  process.exit(0);
}

console.log(
  "Measuring live parse throughput across %s node(s) (%s) via each parser's /stats endpoint...\n" +
    "Note: parses_per_minute is the parser's trailing-60m rate; p50 times are lifetime (since startup) estimates.\n",
  servers.length,
  PARSER_LABEL,
);

type NodeResult = {
  type: string;
  cpuManufacturer: string;
  loc: string;
  ip: string;
  eurMo: number;
  parsesPerMin: number;
  p50ParseMs: number | null;
  p50DownloadMs: number | null;
  totalParses: number;
  uptimeSeconds: number;
  downloadTimeouts: number;
  error?: string;
};

const emptyResult = (
  type: string,
  loc: string,
  ip: string,
  eurMo: number,
  error: string,
): NodeResult => ({
  type,
  cpuManufacturer: "unknown",
  loc,
  ip,
  eurMo,
  parsesPerMin: 0,
  p50ParseMs: null,
  p50DownloadMs: null,
  totalParses: 0,
  uptimeSeconds: 0,
  downloadTimeouts: 0,
  error,
});

const results: NodeResult[] = await Promise.all(
  servers.map(async (s) => {
    const type = s.server_type?.name || "unknown";
    const loc = s.location?.name ?? s.datacenter?.location?.name ?? "unknown";
    const ip = s.public_net?.ipv4?.ip || "";
    const eurMo = serverMonthlyEur(s);

    if (!ip || s.status !== "running") {
      return emptyResult(type, loc, ip || "(none)", eurMo, `status=${s.status}`);
    }

    try {
      const stats = await fetchParserStats(ip);
      return {
        type,
        cpuManufacturer: normalizeCpuManufacturer(
          stats.cpu_manufacturer,
          stats.instance_type,
        ),
        loc,
        ip,
        eurMo,
        parsesPerMin: +(finiteOrNull(stats.parses_per_minute) ?? 0).toFixed(2),
        p50ParseMs: finiteOrNull(stats.p50_parse_time_ms),
        p50DownloadMs: finiteOrNull(stats.p50_download_time_ms),
        totalParses: finiteOrNull(stats.total_parses) ?? 0,
        uptimeSeconds: finiteOrNull(stats.uptime_seconds) ?? 0,
        downloadTimeouts: finiteOrNull(stats.download_timeouts) ?? 0,
      };
    } catch (err) {
      return emptyResult(
        type,
        loc,
        ip,
        eurMo,
        err instanceof Error ? err.message : String(err),
      );
    }
  }),
);

results.sort((a, b) => a.type.localeCompare(b.type) || b.parsesPerMin - a.parsesPerMin);

console.log("=== Per-Node Results ===");
console.table(
  results.map((r) => ({
    type: r.type,
    cpu_manufacturer: r.cpuManufacturer,
    loc: r.loc,
    ip: r.ip,
    parses_per_min: r.parsesPerMin,
    p50_parse_ms: r.p50ParseMs ?? "n/a",
    p50_download_ms: r.p50DownloadMs ?? "n/a",
    total_parses: r.totalParses,
    uptime_h: r.error ? "n/a" : +(r.uptimeSeconds / 3600).toFixed(1),
    download_timeouts: r.downloadTimeouts,
    ...(r.error ? { error: r.error } : {}),
  })),
);

const types = Array.from(new Set(results.map((r) => r.type))).sort();
const summary = types.map((type) => {
  const nodes = results.filter((r) => r.type === type && !r.error);
  // Node p50s are lifetime estimates from disjoint sample reservoirs; they
  // cannot be pooled into an exact cross-node percentile, so the summary
  // reports the median of the per-node p50s.
  const p50ParseValues = nodes
    .map((n) => n.p50ParseMs)
    .filter((v): v is number => v !== null);
  const p50DownloadValues = nodes
    .map((n) => n.p50DownloadMs)
    .filter((v): v is number => v !== null);
  const parsesPerMinPerNode = nodes.length
    ? nodes.reduce((sum, n) => sum + n.parsesPerMin, 0) / nodes.length
    : 0;
  const eurMo = nodes[0]?.eurMo || 0;
  return {
    type,
    nodes: nodes.length,
    eur_mo: eurMo ? eurMo.toFixed(2) : "n/a",
    parses_min_node: +parsesPerMinPerNode.toFixed(2),
    p50_parse_ms: p50ParseValues.length
      ? percentile(p50ParseValues, 0.5)
      : "n/a",
    p50_download_ms: p50DownloadValues.length
      ? percentile(p50DownloadValues, 0.5)
      : "n/a",
    download_timeouts: nodes.reduce((sum, n) => sum + n.downloadTimeouts, 0),
    parses_min_eur: eurMo ? +(parsesPerMinPerNode / eurMo).toFixed(3) : "n/a",
  };
});

console.log("\n=== Summary by Server Type ===");
console.table(summary);
