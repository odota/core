// Rebuilds all Hetzner Cloud parser nodes matching a label selector via the
// Hetzner Cloud API (no SSH required), causing them to boot a fresh image and
// pull the latest odota/parser-haste Docker image via cloud-init.
//
// Usage:
//   HETZNER_TOKEN=... node dev/hetznerParserUpdate.ts
//
// Optional env vars:
//   PARSER_LABEL=role=odota-parser  # Hetzner label selector to match parser nodes
//   IMAGE=docker-ce                 # Hetzner image to rebuild from
//   CONCURRENCY=2                   # number of nodes to rebuild in parallel
//   WAIT=1                          # set to 0 to trigger rebuilds without waiting for completion
//   DRY_RUN=0                       # set to 1 to list matching nodes without rebuilding
//   UPDATE_USER_DATA=0              # set to 1 to replace cloud-init user_data with local
//                                   # dev/parser_external.sh + dev/proxy.sh (otherwise Hetzner
//                                   # reuses each server's existing user_data)
//   SERVICE_REGISTRY_HOST=api.opendota.com  # used when UPDATE_USER_DATA=1
//   RETRIEVER_SECRET=""                     # used when UPDATE_USER_DATA=1
//   PROXY_PORT=80                           # used when UPDATE_USER_DATA=1
//   ENABLE_PROXY=1                          # used when UPDATE_USER_DATA=1

import fs from "node:fs";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const HETZNER_TOKEN = process.env.HETZNER_TOKEN;
if (!HETZNER_TOKEN) {
  throw new Error("HETZNER_TOKEN is required");
}

const PARSER_LABEL = process.env.PARSER_LABEL || "role=odota-parser";
const IMAGE = process.env.IMAGE || "docker-ce";
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || "2"));
const WAIT = process.env.WAIT !== "0";
const DRY_RUN = process.env.DRY_RUN === "1";
const UPDATE_USER_DATA = process.env.UPDATE_USER_DATA === "1";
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

type HetznerServer = {
  id: number;
  name: string;
  status: string;
  labels: Record<string, string>;
  location?: { name?: string };
  datacenter?: { location?: { name?: string } };
  public_net?: { ipv4?: { ip?: string } };
};

type HetznerAction = {
  id: number;
  command: string;
  status: "running" | "success" | "error";
  progress: number;
  error?: { code: string; message: string } | null;
};

type ServersResponse = {
  servers: HetznerServer[];
  meta?: {
    pagination?: {
      next_page: number | null;
    };
  };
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

async function listTaggedServers(
  labelSelector: string,
): Promise<HetznerServer[]> {
  const servers: HetznerServer[] = [];
  let page: number | null = 1;

  while (page !== null) {
    const data: ServersResponse = await hetznerRequest<ServersResponse>(
      "GET",
      `/servers?label_selector=${encodeURIComponent(labelSelector)}&per_page=50&page=${page}`,
    );
    servers.push(...data.servers);
    page = data.meta?.pagination?.next_page ?? null;
  }

  return servers;
}

function buildUserData(): string {
  const parserExternalB64 = fs
    .readFileSync(new URL("./parser_external.sh", import.meta.url))
    .toString("base64");
  const proxyScriptB64 = fs
    .readFileSync(new URL("./proxy.sh", import.meta.url))
    .toString("base64");

  return `#!/bin/bash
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
        `Action ${actionId} failed: ${action.error?.code ?? "unknown"} - ${action.error?.message ?? ""}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

const servers = await listTaggedServers(PARSER_LABEL);
if (!servers.length) {
  console.log("No servers found matching label selector: %s", PARSER_LABEL);
  process.exit(0);
}

console.log(
  "Found %s server(s) matching %s:",
  servers.length,
  PARSER_LABEL,
);
for (const s of servers) {
  console.log(
    "  - %s (id=%s, status=%s, location=%s, ip=%s)",
    s.name,
    s.id,
    s.status,
    s.location?.name ?? s.datacenter?.location?.name ?? "unknown",
    s.public_net?.ipv4?.ip ?? "none",
  );
}

if (DRY_RUN) {
  console.log("DRY_RUN=1 set; skipping rebuilds.");
  process.exit(0);
}

const rebuildBody: Record<string, string> = { image: IMAGE };
if (UPDATE_USER_DATA) {
  rebuildBody.user_data = buildUserData();
}

type RebuildOutcome = {
  server: HetznerServer;
  status: "rebuilt" | "triggered" | "failed";
  detail: string;
};

const results: RebuildOutcome[] = [];
const queue = [...servers];

async function worker() {
  while (queue.length) {
    const server = queue.shift()!;
    console.log(
      "[REBUILD] %s (id=%s) -> image=%s%s...",
      server.name,
      server.id,
      IMAGE,
      UPDATE_USER_DATA ? " (with updated user_data)" : "",
    );
    try {
      const { action } = await hetznerRequest<{ action: HetznerAction }>(
        "POST",
        `/servers/${server.id}/actions/rebuild`,
        rebuildBody,
      );
      if (WAIT) {
        await waitForAction(action.id);
        console.log("[DONE] %s (id=%s, action=%s)", server.name, server.id, action.id);
        results.push({
          server,
          status: "rebuilt",
          detail: `action=${action.id}`,
        });
      } else {
        console.log(
          "[TRIGGERED] %s (id=%s, action=%s)",
          server.name,
          server.id,
          action.id,
        );
        results.push({
          server,
          status: "triggered",
          detail: `action=${action.id}`,
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[FAIL] %s (id=%s): %s", server.name, server.id, detail);
      results.push({ server, status: "failed", detail });
    }
  }
}

await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, servers.length) }, () => worker()),
);

const counts = {
  rebuilt: results.filter((r) => r.status === "rebuilt").length,
  triggered: results.filter((r) => r.status === "triggered").length,
  failed: results.filter((r) => r.status === "failed").length,
};

console.log(
  "\nSummary: %s rebuilt, %s triggered, %s failed",
  counts.rebuilt,
  counts.triggered,
  counts.failed,
);

if (counts.failed > 0) {
  process.exit(1);
}
