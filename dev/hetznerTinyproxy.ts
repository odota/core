/**
 * create-hetzner-vms.ts
 *
 * Creates one or more VMs (servers) on Hetzner Cloud via the Hetzner API.
 *
 * Requirements:
 *   - Node.js 18+ (uses the built-in fetch)
 *   - A Hetzner Cloud API token: https://console.hetzner.cloud -> Project -> Security -> API Tokens
 *
 * Run with ts-node or compile with tsc:
 *   npx ts-node create-hetzner-vms.ts --count 3 --name web --type cx22 --image ubuntu-22.04 --location nbg1
 *
 * Or set the token via env var instead of --token:
 *   export HETZNER_TOKEN=xxxxxxxx
 *
 * CLI options:
 *   --count      number of VMs to create (default: 1)
 *   --name       base name; servers are named "<name>-1", "<name>-2", ... (default: "vm")
 *   --type       Hetzner server type, e.g. cx22, cpx31 (default: "cx22")
 *   --image      image name or ID, e.g. ubuntu-22.04, debian-12 (default: "ubuntu-22.04")
 *   --location   datacenter location, e.g. nbg1, fsn1, hel1, ash, hil (default: "nbg1")
 *   --label      Hetzner label as key=value (repeatable, default: "role=odota-tinyproxy")
 *   --ssh-key    name or ID of an existing SSH key to attach (repeatable, default: "24736594")
 *   --token      API token (falls back to HETZNER_TOKEN env var)
 *   --dry-run    print what would be created without calling the API
 */

interface Args {
  count: number;
  name: string | null;
  type: string;
  image: string;
  location: string;
  labels: Record<string, string>;
  sshKeys: (string | number)[];
  token: string;
  dryRun: boolean;
}

const ADJECTIVES = [
  "swift", "quiet", "amber", "bold", "calm", "eager", "fuzzy", "brisk",
  "lucky", "mellow", "nimble", "plucky", "solar", "vivid", "wandering",
];
const NOUNS = [
  "falcon", "otter", "comet", "boulder", "ember", "harbor", "meadow",
  "quartz", "raven", "summit", "tundra", "willow", "zephyr", "canyon",
];

function randomServerName(): string {
  const adjective = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  const suffix = Math.floor(1000 + Math.random() * 9000); // 4-digit number
  return `${adjective}-${noun}-${suffix}`;
}

function parseLabels(raw: string[]): Record<string, string> {
  return Object.fromEntries(
    raw
      .flatMap((entry) => entry.split(","))
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const idx = entry.indexOf("=");
        return idx === -1
          ? [entry, "true"]
          : [entry.slice(0, idx).trim(), entry.slice(idx + 1).trim()];
      }),
  );
}

function parseArgs(argv: string[]): Args {
  const rawLabels: string[] = [];
  const args: Args = {
    count: 5,
    name: null, // null => generate a random name per server
    type: "cpx11",
    // type: "cx23",
    image: "411926307",
    location: "hil",
    labels: {},
    sshKeys: [],
    token: process.env.HETZNER_TOKEN ?? "",
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--count":
        args.count = parseInt(argv[++i], 10);
        break;
      case "--name":
        args.name = argv[++i];
        break;
      case "--type":
        args.type = argv[++i];
        break;
      case "--image":
        args.image = argv[++i];
        break;
      case "--location":
        args.location = argv[++i];
        break;
      case "--label":
        rawLabels.push(argv[++i]);
        break;
      case "--ssh-key":
        args.sshKeys.push(argv[++i]);
        break;
      case "--token":
        args.token = argv[++i];
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      default:
        console.error(`Unknown argument: ${arg}`);
        printHelp();
        process.exit(1);
    }
  }

  args.labels = parseLabels(
    rawLabels.length > 0
      ? rawLabels
      : [process.env.TINYPROXY_LABEL || "role=odota-tinyproxy"],
  );
  if (args.sshKeys.length === 0) {
    args.sshKeys = (process.env.SSH_KEYS ?? "24736594")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
  } else {
    args.sshKeys = args.sshKeys.map((s) =>
      typeof s === "string" && /^\d+$/.test(s) ? Number(s) : s,
    );
  }

  if (!Number.isFinite(args.count) || args.count < 1) {
    throw new Error("--count must be a positive integer");
  }
  if (!args.dryRun && !args.token) {
    throw new Error(
      "Missing API token. Pass --token <token> or set HETZNER_TOKEN env var."
    );
  }

  return args;
}

function printHelp(): void {
  console.log(`
Usage: create-hetzner-vms [options]

  --count <n>       number of VMs to create (default: 1)
  --name <name>     base name for VMs, suffixed with -1, -2, ... (default: random per server)
  --type <type>     server type, e.g. cx22, cpx31 (default: cpx11)
  --image <image>   image name/ID, e.g. ubuntu-22.04 (default: 411926307)
  --location <loc>  location, e.g. nbg1, fsn1, hel1, ash, hil (default: hil)
  --label <k=v>     Hetzner label to tag VMs (repeatable, default: role=odota-tinyproxy)
  --ssh-key <name>  SSH key name/ID to attach (repeatable, default: 24736594)
  --token <token>   Hetzner API token (or set HETZNER_TOKEN env var)
  --dry-run         print planned actions without calling the API
`);
}

interface CreateServerResponse {
  server: {
    id: number;
    name: string;
    status: string;
    public_net?: { ipv4?: { ip?: string } };
  };
  action?: { id: number; status: string };
  error?: { code: string; message: string };
}

/**
 * Polls the Hetzner API for a server's details until it has a public IPv4
 * address assigned (this is usually available almost immediately, but the
 * server may still be "initializing").
 */
async function waitForIp(
  args: Args,
  serverId: number,
  timeoutMs = 30000,
  intervalMs = 2000
): Promise<string | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`https://api.hetzner.cloud/v1/servers/${serverId}`, {
      headers: { Authorization: `Bearer ${args.token}` },
    });
    const data = (await res.json());
    const ip = data.server?.public_net?.ipv4?.ip;
    if (ip) return ip;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

async function createServer(args: Args, serverName: string): Promise<string | null> {
  const body: Record<string, unknown> = {
    name: serverName,
    server_type: args.type,
    image: args.image,
    location: args.location,
    labels: args.labels,
  };
  if (args.sshKeys.length > 0) {
    body.ssh_keys = args.sshKeys;
  }
 
  if (args.dryRun) {
    console.log(`[dry-run] Would create server:`, body);
    return null;
  }
 
  const res = await fetch("https://api.hetzner.cloud/v1/servers", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${args.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
 
  const data = (await res.json()) as CreateServerResponse;
 
  if (!res.ok) {
    console.error(
      `✗ Failed to create "${serverName}": ${data.error?.code ?? res.status} - ${
        data.error?.message ?? res.statusText
      }`
    );
    return null;
  }
 
  console.log(
    `✓ Created "${data.server.name}" (id: ${data.server.id}, status: ${data.server.status})`
  );
 
  // The IP is often present immediately in the create response; if not,
  // poll briefly until it's assigned.
  let ip = data.server.public_net?.ipv4?.ip ?? null;
  if (!ip) {
    ip = await waitForIp(args, data.server.id);
  }
 
  if (ip) {
    console.log(`  IP: ${ip} -> http://${ip}:8888`);
  } else {
    console.warn(`  ✗ Could not determine IP for "${serverName}" (timed out waiting)`);
  }
 
  return ip;
}
 
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
 
  console.log(
    `Creating ${args.count} VM(s): type=${args.type} image=${args.image} location=${args.location} labels=${JSON.stringify(args.labels)}`
  );

  const ips: string[] = [];

  for (let i = 1; i <= args.count; i++) {
    const serverName = args.name
      ? args.count === 1
        ? args.name
        : `${args.name}-${i}`
      : randomServerName();
    try {
      const ip = await createServer(args, serverName);
      if (ip) ips.push(ip);
    } catch (err) {
      console.error(`✗ Error creating "${serverName}":`, err);
    }
  }

  if (!args.dryRun && ips.length > 0) {
    console.log("\nCreated IPs:");
    for (const ip of ips) {
      console.log(ip);
    }
  }
}

main().catch((err) => {
  console.error("Fatal error:", err.message ?? err);
  process.exit(1);
});