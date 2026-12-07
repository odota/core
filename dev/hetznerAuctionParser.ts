// Finds the most CPU-efficient server currently available on the Hetzner Server
// Auction (ranked by PassMark cpu_benchmark per EUR/month via the Hetzner Robot
// Webservice API), orders it, waits for OS installation, and bootstraps it as
// an external OpenDota parser (+ optional Steam API proxy) using the local
// dev/parser_external.sh and dev/proxy.sh scripts over SSH.
//
// Usage:
//   # Preview top 15 most efficient auction servers without ordering:
//   HETZNER_ROBOT_USER=... HETZNER_ROBOT_PASSWORD=... node dev/hetznerAuctionParser.ts --check
//
//   # Order the #1 most efficient auction server and set it up as a parser:
//   HETZNER_ROBOT_USER=... HETZNER_ROBOT_PASSWORD=... RETRIEVER_SECRET=... \
//     node dev/hetznerAuctionParser.ts
//
// Optional env vars:
//   CHECK_ONLY=0                  # set to 1 (or pass --check) to only list ranked auction stock
//   TEST_ORDER=0                  # set to 1 to pass test=true to Robot transaction endpoint
//   PRODUCT_ID=""                 # order a specific auction product ID instead of auto-picking #1
//   MAX_PRICE_EUR=100             # max monthly net price in EUR (default: 100, set 0 for unlimited)
//   MIN_RAM_GB=16                 # minimum RAM in GB (default: 16)
//   DATACENTERS=""                # optional comma-separated datacenter prefixes, e.g. "FSN1,NBG1,HEL1"
//   DIST=""                       # OS distribution name (default: newest Ubuntu minimal in product.dist)
//   ROBOT_SSH_KEY_FINGERPRINT=""  # Robot SSH key fingerprint (default: first key from GET /key)
//   SSH_KEY=""                    # local SSH private key path for post-install bootstrap
//   SERVICE_REGISTRY_HOST=api.opendota.com
//   RETRIEVER_SECRET=""
//   PROXY_PORT=80
//   ENABLE_PROXY=1                # set to 0 to run parser only

import { spawn } from "node:child_process";
import fs from "node:fs";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const ROBOT_USER = process.env.HETZNER_ROBOT_USER;
const ROBOT_PASS = process.env.HETZNER_ROBOT_PASSWORD;
if (!ROBOT_USER || !ROBOT_PASS) {
  throw new Error(
    "HETZNER_ROBOT_USER and HETZNER_ROBOT_PASSWORD are required (from robot.hetzner.com -> Settings -> Webservice)",
  );
}

const CHECK_ONLY =
  process.env.CHECK_ONLY === "1" ||
  process.argv.includes("--check") ||
  process.argv.includes("--dry-run");
const TEST_ORDER = process.env.TEST_ORDER === "1";
const EXPLICIT_PRODUCT_ID = process.env.PRODUCT_ID
  ? Number(process.env.PRODUCT_ID)
  : null;
const MAX_PRICE_EUR =
  process.env.MAX_PRICE_EUR === "0"
    ? Infinity
    : Number(process.env.MAX_PRICE_EUR || "100");
const MIN_RAM_GB = Number(process.env.MIN_RAM_GB || "16");
const DATACENTERS = (process.env.DATACENTERS || "")
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);
const PREFERRED_DIST = process.env.DIST || "";
const ROBOT_SSH_KEY_FINGERPRINT = process.env.ROBOT_SSH_KEY_FINGERPRINT || "";
const SSH_KEY = process.env.SSH_KEY || "";
const SERVICE_REGISTRY_HOST =
  process.env.SERVICE_REGISTRY_HOST || "api.opendota.com";
const RETRIEVER_SECRET = process.env.RETRIEVER_SECRET || "";
const PROXY_PORT = process.env.PROXY_PORT || "80";
const ENABLE_PROXY = process.env.ENABLE_PROXY !== "0";

const ROBOT_BASE = "https://robot-ws.your-server.de";
const AUTH_HEADER =
  "Basic " + Buffer.from(`${ROBOT_USER}:${ROBOT_PASS}`).toString("base64");

type MarketProduct = {
  id: number;
  name: string;
  cpu: string;
  cpu_benchmark: number;
  memory_size: number;
  hdd_size: number;
  hdd_count: number;
  hdd_text?: string;
  datacenter: string;
  dist: string[];
  price: string;
  price_vat?: string;
  price_setup?: string;
  fixed_price?: boolean;
};

type MarketTransaction = {
  id: string;
  status: "in process" | "ready" | "cancelled";
  server_number?: number | null;
  server_ip?: string | null;
  product?: { id: number; name: string; cpu?: string };
};

type RobotKey = {
  key: {
    name: string;
    fingerprint: string;
    type: string;
  };
};

async function robotRequest<T>(
  method: "GET" | "POST",
  path: string,
  formParams?: URLSearchParams,
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: AUTH_HEADER,
  };
  let body: string | undefined;
  if (formParams) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = formParams.toString();
  }
  const resp = await fetch(`${ROBOT_BASE}${path}`, {
    method,
    headers,
    body,
  });
  if (!resp.ok) {
    throw new Error(
      `Hetzner Robot ${method} ${path} error (${resp.status}): ${await resp.text()}`,
    );
  }
  return resp.json();
}

function pickDist(available: string[]): string {
  if (PREFERRED_DIST) {
    return PREFERRED_DIST;
  }
  const ubuntuMinimal = available
    .filter((d) => /^Ubuntu \d+\.\d+.*minimal/i.test(d))
    .sort()
    .reverse();
  if (ubuntuMinimal.length) {
    return ubuntuMinimal[0];
  }
  const ubuntuAny = available
    .filter((d) => /^Ubuntu/i.test(d))
    .sort()
    .reverse();
  if (ubuntuAny.length) {
    return ubuntuAny[0];
  }
  throw new Error(
    `No Ubuntu distribution found in product.dist (${available.join(", ")}); set DIST explicitly`,
  );
}

function runSshScript(
  host: string,
  script: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ConnectTimeout=15",
    ];
    if (SSH_KEY) {
      args.push("-i", SSH_KEY);
    }
    args.push(`root@${host}`, "bash", "-s");

    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const s = chunk.toString();
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const s = chunk.toString();
      stderr += s;
      process.stderr.write(s);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`SSH exited with code ${code}: ${stderr.trim()}`));
      }
    });
    child.stdin.end(script);
  });
}

async function waitForSsh(host: string, timeoutMs = 10 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await runSshScript(host, "echo ssh-ready >/dev/null");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10000));
    }
  }
  throw new Error(`Timed out waiting for SSH on root@${host}`);
}

// 1. Fetch & rank live Server Auction inventory by cpu_benchmark / price
const rawProducts = await robotRequest<{ product: MarketProduct }[]>(
  "GET",
  "/order/server_market/product",
);

const ranked = rawProducts
  .map((entry) => {
    const p = entry.product;
    const priceEur = Number(p.price || p.price_vat || 0);
    const setupEur = Number(p.price_setup || 0);
    const efficiency =
      priceEur > 0 && p.cpu_benchmark > 0 ? p.cpu_benchmark / priceEur : 0;
    return { product: p, priceEur, setupEur, efficiency };
  })
  .filter(({ product: p, priceEur, setupEur, efficiency }) => {
    if (EXPLICIT_PRODUCT_ID) {
      return p.id === EXPLICIT_PRODUCT_ID;
    }
    if (efficiency <= 0 || priceEur > MAX_PRICE_EUR || setupEur > 0) {
      return false;
    }
    if (p.memory_size < MIN_RAM_GB) {
      return false;
    }
    if (
      DATACENTERS.length &&
      !DATACENTERS.some((dc) => p.datacenter.toUpperCase().startsWith(dc))
    ) {
      return false;
    }
    return true;
  })
  .sort(
    (a, b) =>
      b.efficiency - a.efficiency ||
      b.product.cpu_benchmark - a.product.cpu_benchmark,
  );

if (!ranked.length) {
  throw new Error("No matching Hetzner Auction servers found");
}

console.log(
  "Top %s most efficient Hetzner Auction servers (of %s matching):",
  Math.min(15, ranked.length),
  ranked.length,
);
console.table(
  ranked.slice(0, 15).map(({ product: p, priceEur, efficiency }) => ({
    id: p.id,
    cpu: p.cpu,
    benchmark: p.cpu_benchmark,
    ram_gb: p.memory_size,
    dc: p.datacenter,
    eur_mo: priceEur.toFixed(2),
    bench_per_eur: Math.round(efficiency),
    hdd: p.hdd_text || `${p.hdd_count}x ${p.hdd_size}GB`,
  })),
);

if (CHECK_ONLY) {
  process.exit(0);
}

// 2. Resolve SSH key fingerprint in Robot
let sshFingerprint = ROBOT_SSH_KEY_FINGERPRINT;
if (!sshFingerprint) {
  const keys = await robotRequest<RobotKey[]>("GET", "/key");
  if (!keys.length) {
    throw new Error(
      "No SSH keys registered in Hetzner Robot; add one at robot.hetzner.com or set ROBOT_SSH_KEY_FINGERPRINT",
    );
  }
  sshFingerprint = keys[0].key.fingerprint;
  console.log(
    "Using Robot SSH key: %s (%s)",
    keys[0].key.name,
    sshFingerprint,
  );
}

// 3. Order the #1 most efficient server
const chosen = ranked[0];
const dist = pickDist(chosen.product.dist || []);
console.log(
  "\nOrdering auction server #%s: %s (benchmark=%s, %s GB RAM, €%s/mo, %s bench/€, dc=%s, dist=%s)%s...",
  chosen.product.id,
  chosen.product.cpu,
  chosen.product.cpu_benchmark,
  chosen.product.memory_size,
  chosen.priceEur.toFixed(2),
  Math.round(chosen.efficiency),
  chosen.product.datacenter,
  dist,
  TEST_ORDER ? " [TEST MODE]" : "",
);

const orderParams = new URLSearchParams();
orderParams.set("product_id", String(chosen.product.id));
orderParams.set("dist", dist);
orderParams.append("authorized_key[]", sshFingerprint);
if (TEST_ORDER) {
  orderParams.set("test", "true");
}

const { transaction: initialTx } = await robotRequest<{
  transaction: MarketTransaction;
}>("POST", "/order/server_market/transaction", orderParams);

console.log(
  "Order placed: transaction=%s, status=%s",
  initialTx.id,
  initialTx.status,
);

if (TEST_ORDER) {
  console.log("TEST_ORDER=1 complete; skipping provisioning wait and bootstrap.");
  process.exit(0);
}

// 4. Poll until bare-metal OS installation finishes
let tx = initialTx;
const pollStart = Date.now();
while (tx.status === "in process") {
  if (Date.now() - pollStart > 30 * 60 * 1000) {
    throw new Error(`Timed out waiting for transaction ${tx.id} to become ready`);
  }
  console.log(
    "[%s] Waiting for provisioning (transaction=%s, status=%s)...",
    new Date().toISOString(),
    tx.id,
    tx.status,
  );
  await new Promise((resolve) => setTimeout(resolve, 15000));
  const res = await robotRequest<{ transaction: MarketTransaction }>(
    "GET",
    `/order/server_market/transaction/${encodeURIComponent(tx.id)}`,
  );
  tx = res.transaction;
}

if (tx.status !== "ready" || !tx.server_ip) {
  throw new Error(
    `Transaction ${tx.id} ended with status=${tx.status}, ip=${tx.server_ip ?? "none"}`,
  );
}

const serverIp = tx.server_ip;
console.log(
  "Server provisioned: number=%s, ip=%s. Waiting for SSH...",
  tx.server_number,
  serverIp,
);
await waitForSsh(serverIp);

// 5. Bootstrap using local dev/parser_external.sh + dev/proxy.sh (zero GitHub dependency)
const parserExternalB64 = fs
  .readFileSync(new URL("./parser_external.sh", import.meta.url))
  .toString("base64");
const proxyScriptB64 = fs
  .readFileSync(new URL("./proxy.sh", import.meta.url))
  .toString("base64");

const bootstrapScript = `set -euo pipefail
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

console.log("Bootstrapping parser (+ proxy=%s) on %s...", ENABLE_PROXY, serverIp);
await runSshScript(serverIp, bootstrapScript);

console.log("\nAuction parser ready:");
console.log("  Server #: ", tx.server_number);
console.log("  IPv4:     ", serverIp);
console.log("  CPU:      ", chosen.product.cpu, `(benchmark ${chosen.product.cpu_benchmark})`);
console.log("  Price:    ", `€${chosen.priceEur.toFixed(2)}/mo (${Math.round(chosen.efficiency)} bench/€)`);
console.log("  Parser:   ", `http://${serverIp}:5600/healthz`);
if (ENABLE_PROXY) {
  console.log("  Proxy:    ", `http://${serverIp}:${PROXY_PORT}/healthz`);
}
