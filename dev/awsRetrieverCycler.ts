// Cycles odota/retriever:latest tasks on AWS ECS Fargate Spot across multiple
// AWS regions with per-second billing and fresh public IPv4 addresses.
// Uses Node built-in crypto + fetch (SigV4) — no AWS SDK dependency required.
//
// Auto-bootstraps each region on first use (idempotent):
//   - ECS cluster ("odota-retriever") with FARGATE_SPOT capacity provider
//   - Security group ("odota-retriever") in the default VPC allowing TCP RETRIEVER_PORT
//   - Fargate task definition ("odota-retriever", 0.25 vCPU / 0.5 GB RAM)
//
// Usage:
//   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... RETRIEVER_SECRET=... \
//     node dev/awsRetrieverCycler.ts
//
// Optional env vars:
//   AWS_REGIONS="us-east-1,us-east-2,us-west-2,eu-central-1,eu-west-1,ap-southeast-1"
//   RETRIEVER_COUNT=1                  # target concurrent retriever tasks
//   RETRIEVER_MAX_UPTIME_SEC=600       # max lifetime per task before StopTask (default: 10 min)
//   CLUSTER_NAME=odota-retriever
//   TASK_FAMILY=odota-retriever
//   SECURITY_GROUP_NAME=odota-retriever
//   SERVICE_REGISTRY_HOST=api.opendota.com
//   RETRIEVER_SECRET=""
//   RETRIEVER_PORT=80
//   RETRIEVER_IMAGE=odota/retriever:latest
//   USE_SPOT=1                         # set to 0 to use on-demand FARGATE instead of FARGATE_SPOT
//   ONCE=0                             # set to 1 to launch one task and exit

import crypto from "node:crypto";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch {}

const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID;
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY;
const AWS_SESSION_TOKEN = process.env.AWS_SESSION_TOKEN || "";
if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
  throw new Error(
    "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required",
  );
}

const AWS_REGIONS = (
  process.env.AWS_REGIONS ||
  "us-east-1,us-east-2,us-west-2,eu-central-1,eu-west-1,ap-southeast-1"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const RETRIEVER_COUNT = Number(process.env.RETRIEVER_COUNT || "1");
const RETRIEVER_MAX_UPTIME_SEC = Number(
  process.env.RETRIEVER_MAX_UPTIME_SEC || "600",
);
const CLUSTER_NAME = process.env.CLUSTER_NAME || "odota-retriever";
const TASK_FAMILY = process.env.TASK_FAMILY || "odota-retriever";
const SECURITY_GROUP_NAME =
  process.env.SECURITY_GROUP_NAME || "odota-retriever";
const SERVICE_REGISTRY_HOST =
  process.env.SERVICE_REGISTRY_HOST || "api.opendota.com";
const RETRIEVER_SECRET = process.env.RETRIEVER_SECRET || "";
const RETRIEVER_PORT = Number(process.env.RETRIEVER_PORT || "80");
const RETRIEVER_IMAGE = process.env.RETRIEVER_IMAGE || "odota/retriever:latest";
const USE_SPOT = process.env.USE_SPOT !== "0";
const ONCE = process.env.ONCE === "1";

function sha256Hex(data: string): string {
  return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: crypto.BinaryLike, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

async function awsSignedPost(
  service: "ecs" | "ec2",
  region: string,
  body: string,
  extraHeaders: Record<string, string>,
): Promise<{ status: number; text: string }> {
  const host = `${service}.${region}.amazonaws.com`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const headers: Record<string, string> = {
    host,
    "x-amz-date": amzDate,
    ...extraHeaders,
  };
  if (AWS_SESSION_TOKEN) {
    headers["x-amz-security-token"] = AWS_SESSION_TOKEN;
  }

  const sortedKeys = Object.keys(headers)
    .map((k) => k.toLowerCase())
    .sort();
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v.trim();
  }

  const canonicalHeaders = sortedKeys
    .map((k) => `${k}:${lowerHeaders[k]}\n`)
    .join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${AWS_SECRET_ACCESS_KEY}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${AWS_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const resp = await fetch(`https://${host}/`, {
    method: "POST",
    headers: {
      ...lowerHeaders,
      authorization,
    },
    body,
  });
  return { status: resp.status, text: await resp.text() };
}

async function ecsCall<T>(
  region: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const { status, text } = await awsSignedPost(
    "ecs",
    region,
    JSON.stringify(payload),
    {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `AmazonEC2ContainerServiceV20141113.${action}`,
    },
  );
  if (status < 200 || status >= 300) {
    throw new Error(`ECS ${action} (${region}) error (${status}): ${text}`);
  }
  return text ? JSON.parse(text) : ({} as T);
}

async function ec2Call(
  region: string,
  params: Record<string, string>,
): Promise<string> {
  const search = new URLSearchParams({
    Version: "2016-11-15",
    ...params,
  });
  const { status, text } = await awsSignedPost("ec2", region, search.toString(), {
    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
  });
  if (status < 200 || status >= 300) {
    throw new Error(
      `EC2 ${params.Action} (${region}) error (${status}): ${text}`,
    );
  }
  return text;
}

type RegionResources = {
  subnets: string[];
  securityGroupId: string;
  taskDefinitionArn: string;
};

const regionCache = new Map<string, RegionResources>();

async function bootstrapRegion(region: string): Promise<RegionResources> {
  const cached = regionCache.get(region);
  if (cached) {
    return cached;
  }

  console.log("[%s] Bootstrapping ECS Fargate resources...", region);

  // 1. Ensure ECS cluster exists with FARGATE_SPOT + FARGATE capacity providers
  await ecsCall(region, "CreateCluster", {
    clusterName: CLUSTER_NAME,
    capacityProviders: ["FARGATE_SPOT", "FARGATE"],
    defaultCapacityProviderStrategy: [
      {
        capacityProvider: USE_SPOT ? "FARGATE_SPOT" : "FARGATE",
        weight: 1,
      },
    ],
  });

  // 2. Find default VPC and its subnets
  const vpcXml = await ec2Call(region, {
    Action: "DescribeVpcs",
    "Filter.1.Name": "is-default",
    "Filter.1.Value.1": "true",
  });
  const vpcId = vpcXml.match(/<vpcId>([^<]+)<\/vpcId>/)?.[1];
  if (!vpcId) {
    throw new Error(`No default VPC found in region ${region}`);
  }

  const subnetXml = await ec2Call(region, {
    Action: "DescribeSubnets",
    "Filter.1.Name": "vpc-id",
    "Filter.1.Value.1": vpcId,
  });
  const subnets = Array.from(
    subnetXml.matchAll(/<subnetId>([^<]+)<\/subnetId>/g),
    (m) => m[1],
  );
  if (!subnets.length) {
    throw new Error(`No subnets found in default VPC ${vpcId} (${region})`);
  }

  // 3. Ensure security group exists allowing inbound RETRIEVER_PORT
  const sgXml = await ec2Call(region, {
    Action: "DescribeSecurityGroups",
    "Filter.1.Name": "vpc-id",
    "Filter.1.Value.1": vpcId,
    "Filter.2.Name": "group-name",
    "Filter.2.Value.1": SECURITY_GROUP_NAME,
  });
  let securityGroupId = sgXml.match(/<groupId>([^<]+)<\/groupId>/)?.[1];
  if (!securityGroupId) {
    const createSgXml = await ec2Call(region, {
      Action: "CreateSecurityGroup",
      GroupName: SECURITY_GROUP_NAME,
      GroupDescription: "OpenDota retriever inbound HTTP",
      VpcId: vpcId,
    });
    securityGroupId = createSgXml.match(/<groupId>([^<]+)<\/groupId>/)?.[1];
    if (!securityGroupId) {
      throw new Error(`Failed to create security group in ${region}`);
    }
    await ec2Call(region, {
      Action: "AuthorizeSecurityGroupIngress",
      GroupId: securityGroupId,
      IpProtocol: "tcp",
      FromPort: String(RETRIEVER_PORT),
      ToPort: String(RETRIEVER_PORT),
      CidrIp: "0.0.0.0/0",
    });
  }

  // 4. Register Fargate task definition (0.25 vCPU / 0.5 GB RAM)
  const td = await ecsCall<{
    taskDefinition: { taskDefinitionArn: string };
  }>(region, "RegisterTaskDefinition", {
    family: TASK_FAMILY,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "256",
    memory: "512",
    runtimePlatform: {
      cpuArchitecture: "X86_64",
      operatingSystemFamily: "LINUX",
    },
    containerDefinitions: [
      {
        name: "retriever",
        image: RETRIEVER_IMAGE,
        essential: true,
        portMappings: [
          {
            containerPort: RETRIEVER_PORT,
            protocol: "tcp",
          },
        ],
        environment: [
          { name: "NODE_ENV", value: "production" },
          { name: "RETRIEVER_PORT", value: String(RETRIEVER_PORT) },
          { name: "ROLE", value: "retriever" },
          { name: "SERVICE_REGISTRY_HOST", value: SERVICE_REGISTRY_HOST },
          { name: "RETRIEVER_SECRET", value: RETRIEVER_SECRET },
        ],
      },
    ],
  });

  const resources: RegionResources = {
    subnets,
    securityGroupId,
    taskDefinitionArn: td.taskDefinition.taskDefinitionArn,
  };
  regionCache.set(region, resources);
  console.log(
    "[%s] Ready (subnets=%s, sg=%s, td=%s)",
    region,
    subnets.length,
    securityGroupId,
    resources.taskDefinitionArn,
  );
  return resources;
}

async function launchRetrieverTask(region: string): Promise<string | null> {
  const res = await bootstrapRegion(region);
  const subnet = res.subnets[Math.floor(Math.random() * res.subnets.length)];
  const run = await ecsCall<{
    tasks: { taskArn: string; lastStatus: string }[];
    failures: { arn?: string; reason?: string }[];
  }>(region, "RunTask", {
    cluster: CLUSTER_NAME,
    taskDefinition: res.taskDefinitionArn,
    count: 1,
    capacityProviderStrategy: [
      {
        capacityProvider: USE_SPOT ? "FARGATE_SPOT" : "FARGATE",
        weight: 1,
      },
    ],
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets: [subnet],
        securityGroups: [res.securityGroupId],
        assignPublicIp: "ENABLED",
      },
    },
  });

  if (run.failures?.length) {
    console.warn("[%s] RunTask failure:", region, run.failures);
  }
  const taskArn = run.tasks?.[0]?.taskArn ?? null;
  if (!taskArn) {
    return null;
  }
  console.log(
    "[%s] Launched %s in %s (%s)",
    new Date().toISOString(),
    taskArn.split("/").pop(),
    region,
    subnet,
  );

  // Enforce hard max uptime so a stuck task cannot bill indefinitely
  if (!ONCE && RETRIEVER_MAX_UPTIME_SEC > 0) {
    setTimeout(async () => {
      try {
        await ecsCall(region, "StopTask", {
          cluster: CLUSTER_NAME,
          task: taskArn,
          reason: `Max uptime (${RETRIEVER_MAX_UPTIME_SEC}s) reached`,
        });
        console.log(
          "[%s] Stopped %s (%s) after %ss max uptime",
          new Date().toISOString(),
          taskArn.split("/").pop(),
          region,
          RETRIEVER_MAX_UPTIME_SEC,
        );
      } catch (err) {
        // Ignore if the task already exited via selfDestruct()
        console.warn(
          "[%s] StopTask %s: %s",
          region,
          taskArn.split("/").pop(),
          err instanceof Error ? err.message : String(err),
        );
      }
    }, RETRIEVER_MAX_UPTIME_SEC * 1000);
  }

  return taskArn;
}

if (!Number.isFinite(RETRIEVER_COUNT) || RETRIEVER_COUNT <= 0) {
  console.log("RETRIEVER_COUNT is %s; exiting.", RETRIEVER_COUNT);
  process.exit(0);
}

console.log(
  "AWS Fargate %s cycler starting: count=%s, maxUptime=%ss, regions=%s",
  USE_SPOT ? "SPOT" : "ON-DEMAND",
  RETRIEVER_COUNT,
  RETRIEVER_MAX_UPTIME_SEC,
  AWS_REGIONS.join(","),
);

let idx = 0;
while (true) {
  const region = AWS_REGIONS[idx % AWS_REGIONS.length];
  idx += 1;
  try {
    const taskArn = await launchRetrieverTask(region);
    if (ONCE) {
      process.exit(taskArn ? 0 : 1);
    }
    const delayMs = Math.max(
      1000,
      Math.floor((RETRIEVER_MAX_UPTIME_SEC * 0.95 * 1000) / RETRIEVER_COUNT),
    );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  } catch (err) {
    console.error(
      "[%s] Error launching retriever:",
      region,
      err instanceof Error ? err.message : String(err),
    );
    if (ONCE) {
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
