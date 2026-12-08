// Measures real-world production parse throughput and latency across all
// Hetzner Cloud parser nodes (matching PARSER_LABEL), grouped by server type
// (e.g. cx23 vs cax11), using each node's `parseServer` container logs over SSH.
//
// Usage:
//   node dev/hetznerParserBench.ts
//   WINDOW_MIN=60 node dev/hetznerParserBench.ts
//
// Optional env vars:
//   PARSER_LABEL=role=odota-parser  # Hetzner label selector for parser nodes
//   WINDOW_MIN=15                   # log lookback window in minutes (default: 15)
//   SSH_USER=root
//   SSH_PORT=22
//   SSH_KEY=""                      # optional path to SSH private key
//   CONTAINER_NAME=parseServer

import { spawn } from "node:child_process";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const PARSER_LABEL = process.env.PARSER_LABEL || "role=odota-parser";
const WINDOW_MIN = Math.max(1, Number(process.env.WINDOW_MIN || "15"));
const SSH_USER = process.env.SSH_USER || "root";
const SSH_PORT = process.env.SSH_PORT || "22";
const SSH_KEY = process.env.SSH_KEY || "";
const CONTAINER_NAME = process.env.CONTAINER_NAME || "parseServer";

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

function runSsh(ip: string, cmd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ConnectTimeout=10",
      "-p",
      SSH_PORT,
    ];
    if (SSH_KEY) {
      args.push("-i", SSH_KEY);
    }
    args.push(`${SSH_USER}@${ip}`, cmd);

    const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || `SSH exited with code ${code}`));
      }
    });
  });
}

function percentile(arr: number[], p: number): number {
  if (!arr.length) {
    return 0;
  }
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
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
  "Measuring live parse throughput over the last %sm across %s node(s) (%s)...\n",
  WINDOW_MIN,
  servers.length,
  PARSER_LABEL,
);

const remoteCmd = `docker logs --since ${WINDOW_MIN}m ${CONTAINER_NAME} 2>&1 | grep -oE 'decompress\\+parse: [0-9]+ms' | awk '{print $2}' | tr -d ms; echo '---LOAD---'; cut -d' ' -f1-3 /proc/loadavg`;

type NodeResult = {
  type: string;
  loc: string;
  ip: string;
  eurMo: number;
  parses: number;
  parsesPerMin: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  load: string;
  error?: string;
  times: number[];
};

const results: NodeResult[] = await Promise.all(
  servers.map(async (s) => {
    const type = s.server_type?.name || "unknown";
    const loc = s.location?.name ?? s.datacenter?.location?.name ?? "unknown";
    const ip = s.public_net?.ipv4?.ip || "";
    const eurMo = serverMonthlyEur(s);

    if (!ip || s.status !== "running") {
      return {
        type,
        loc,
        ip: ip || "(none)",
        eurMo,
        parses: 0,
        parsesPerMin: 0,
        avgMs: 0,
        p50Ms: 0,
        p90Ms: 0,
        load: "",
        error: `status=${s.status}`,
        times: [],
      };
    }

    try {
      const out = await runSsh(ip, remoteCmd);
      const [timesPart, loadPart] = out.split("---LOAD---");
      const times = (timesPart || "")
        .trim()
        .split("\n")
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
      const avgMs = times.length
        ? Math.round(times.reduce((a, b) => a + b, 0) / times.length)
        : 0;
      return {
        type,
        loc,
        ip,
        eurMo,
        parses: times.length,
        parsesPerMin: +(times.length / WINDOW_MIN).toFixed(2),
        avgMs,
        p50Ms: percentile(times, 0.5),
        p90Ms: percentile(times, 0.9),
        load: (loadPart || "").trim(),
        times,
      };
    } catch (err) {
      return {
        type,
        loc,
        ip,
        eurMo,
        parses: 0,
        parsesPerMin: 0,
        avgMs: 0,
        p50Ms: 0,
        p90Ms: 0,
        load: "",
        error: err instanceof Error ? err.message : String(err),
        times: [],
      };
    }
  }),
);

results.sort((a, b) => a.type.localeCompare(b.type) || b.parses - a.parses);

console.log("=== Per-Node Results (last %sm) ===", WINDOW_MIN);
console.table(
  results.map((r) => ({
    type: r.type,
    loc: r.loc,
    ip: r.ip,
    parses: r.parses,
    parses_per_min: r.parsesPerMin,
    avg_ms: r.avgMs,
    p50_ms: r.p50Ms,
    p90_ms: r.p90Ms,
    load_1_5_15: r.load,
    ...(r.error ? { error: r.error } : {}),
  })),
);

const types = Array.from(new Set(results.map((r) => r.type))).sort();
const summary = types.map((type) => {
  const nodes = results.filter((r) => r.type === type && !r.error);
  const allTimes = nodes.flatMap((n) => n.times);
  const totalParses = allTimes.length;
  const parsesPerMinPerNode = nodes.length
    ? totalParses / (WINDOW_MIN * nodes.length)
    : 0;
  const avgMs = allTimes.length
    ? Math.round(allTimes.reduce((a, b) => a + b, 0) / allTimes.length)
    : 0;
  const eurMo = nodes[0]?.eurMo || 0;
  return {
    type,
    nodes: nodes.length,
    eur_mo: eurMo ? eurMo.toFixed(2) : "n/a",
    total_parses: totalParses,
    parses_min_node: +parsesPerMinPerNode.toFixed(2),
    avg_ms: avgMs,
    p50_ms: percentile(allTimes, 0.5),
    p90_ms: percentile(allTimes, 0.9),
    parses_min_eur: eurMo ? +(parsesPerMinPerNode / eurMo).toFixed(3) : "n/a",
  };
});

console.log("\n=== Summary by Server Type (last %sm) ===", WINDOW_MIN);
console.table(summary);
