/**
 * Fetches only the root Dota 2 .proto files we use (and their transitive imports)
 * into a temporary directory, then compiles them into proto/retriever.json and
 * proto/meta.json.
 *
 * Run via:
 *   npm run updateproto
 *   (or: npx --yes --package protobufjs node dev/updateProtos.ts)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

function loadProtobufJs(): any {
  const npxBin = (process.env.PATH || "")
    .split(path.delimiter)
    .find(
      (p) =>
        p.includes("_npx") && p.endsWith(path.join("node_modules", ".bin")),
    );
  if (npxBin) {
    return createRequire(path.join(path.dirname(npxBin), "package.json"))(
      "protobufjs",
    );
  }
  return createRequire(import.meta.url)("protobufjs");
}

const ProtoBuf = loadProtobufJs();

const ROOT_PROTOS = [
  "gcsystemmsgs.proto",
  "enums_clientserver.proto",
  "dota_gcmessages_msgid.proto",
  "dota_gcmessages_client.proto",
  "dota_match_metadata.proto",
];

const DOTA_PROTO_BASE =
  "https://raw.githubusercontent.com/SteamDatabase/GameTracking-Dota2/master/Protobufs/";
const GOOGLE_PROTO_BASE =
  "https://raw.githubusercontent.com/protocolbuffers/protobuf/main/src/";

function compilePruned(
  protoFiles: string[],
  requiredSymbols: string[],
  outputPath: string,
) {
  const root = new ProtoBuf.Root();
  root.loadSync(protoFiles, { keepCase: true });
  root.resolveAll();

  const keep = new Set<string>();
  function collect(obj: any) {
    if (!obj || keep.has(obj.fullName)) {
      return;
    }
    keep.add(obj.fullName);
    if (obj.parent && obj.parent !== root) {
      collect(obj.parent);
    }
    if (obj instanceof ProtoBuf.Type) {
      for (const field of obj.fieldsArray) {
        if (field.resolvedType) {
          collect(field.resolvedType);
        }
        if (field.resolvedKeyType) {
          collect(field.resolvedKeyType);
        }
      }
    }
  }

  for (const name of requiredSymbols) {
    collect(root.lookup(name));
  }

  function pruneJson(
    node: Record<string, any>,
    prefix: string,
  ): Record<string, any> {
    const out: Record<string, any> = { ...node };
    if (node.nested) {
      const nested: Record<string, any> = {};
      for (const [key, val] of Object.entries(node.nested)) {
        const fullName = `${prefix}.${key}`;
        if (keep.has(fullName)) {
          nested[key] = pruneJson(val as Record<string, any>, fullName);
        }
      }
      if (Object.keys(nested).length > 0) {
        out.nested = nested;
      } else {
        delete out.nested;
      }
    }
    return out;
  }

  const pruned = pruneJson(root.toJSON({ keepComments: false }), "");
  const serialized = JSON.stringify(pruned);
  fs.writeFileSync(outputPath, serialized);
  console.log(
    "Compiled %d protobuf symbols to %s (%d bytes)",
    keep.size,
    outputPath,
    serialized.length,
  );
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "odota-protos-"));
try {
  const fetched = new Set<string>();
  const queue = [...ROOT_PROTOS];

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (fetched.has(file)) {
      continue;
    }
    fetched.add(file);

    const url = file.startsWith("google/protobuf/")
      ? GOOGLE_PROTO_BASE + file
      : DOTA_PROTO_BASE + file;
    console.log("Fetching %s", file);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${url}: ${resp.status}`);
    }
    const text = await resp.text();
    const outPath = path.join(tmpDir, file);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text);

    for (const match of text.matchAll(
      /^\s*import\s+(?:public\s+|weak\s+)?"([^"]+)";/gm,
    )) {
      if (!fetched.has(match[1])) {
        queue.push(match[1]);
      }
    }
  }

  console.log("Fetched %d .proto files", fetched.size);
  fs.mkdirSync("./proto", { recursive: true });

  compilePruned(
    [
      path.join(tmpDir, "gcsystemmsgs.proto"),
      path.join(tmpDir, "enums_clientserver.proto"),
      path.join(tmpDir, "dota_gcmessages_msgid.proto"),
      path.join(tmpDir, "dota_gcmessages_client.proto"),
    ],
    [
      "EGCBaseClientMsg",
      "EDOTAGCMsg",
      "CMsgClientToGCGetProfileCard",
      "CMsgDOTAProfileCard",
      "CMsgGCMatchDetailsRequest",
      "CMsgGCMatchDetailsResponse",
    ],
    "./proto/retriever.json",
  );

  compilePruned(
    [path.join(tmpDir, "dota_match_metadata.proto")],
    ["CDOTAMatchMetadataFile"],
    "./proto/meta.json",
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
