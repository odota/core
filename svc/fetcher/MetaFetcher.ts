import fs from "node:fs";
import { spawn } from "node:child_process";
import { zstdDecompress as zstdDecompressCb } from "node:zlib";
import { promisify } from "node:util";
import { ProtoRoot } from "../util/protobuf.ts";
import { buildReplayUrl } from "../util/utility.ts";
import { MatchFetcherBase } from "./MatchFetcherBase.ts";
import { GcdataFetcher } from "./GcdataFetcher.ts";
import { redisCount } from "../store/redis.ts";
import { buffer } from "node:stream/consumers";

const zstdDecompress = promisify(zstdDecompressCb);

const gcFetcher = new GcdataFetcher();

// Get a sample meta file
// curl http://replay117.valve.net/570/7468445438_1951738768.meta.bz2

const builder = ProtoRoot.fromJSON(
  JSON.parse(fs.readFileSync("./proto/meta.json", "utf8")),
);
const CDOTAMatchMetadataFile = builder.lookupType("CDOTAMatchMetadataFile");

export class MetaFetcher extends MatchFetcherBase<Record<string, any>> {
  getData = async (_matchId: number) => {
    return null;
  };
  fetchData = async (matchId: number) => {
    const gcdata = await gcFetcher.getData(matchId);
    if (!gcdata) {
      return { data: null, error: "no gcdata" };
    }
    const url = buildReplayUrl(
      gcdata.match_id,
      gcdata.cluster,
      gcdata.replay_salt,
      true,
    );
    // Timings:
    // DL: 1072ms (curl http://replay152.valve.net/570/7503212404_1277518156.meta.bz2)
    // bunzip2: 13ms (bunzip2 7503212404_1277518156.meta.bz2)
    // parse: ~50ms
    // If we want to cache meta files, we can cache the bz2 versions and it won't add very much parse time
    const start = Date.now();
    const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) {
      return { data: null, error: `meta fetch failed: ${resp.status}` };
    }
    const bzIn = Buffer.from(await resp.arrayBuffer());
    // Detect compression by magic bytes rather than URL extension: Valve switched
    // meta files from bzip2 to Zstandard around 2026-07-27, keeping the .bz2 extension
    const isZstd = bzIn.length >= 4 && bzIn.readUInt32LE(0) === 0xfd2fb528;
    const isBzip2 =
      bzIn.length >= 3 &&
      bzIn[0] === 0x42 &&
      bzIn[1] === 0x5a &&
      bzIn[2] === 0x68;
    let outBuf: Buffer;
    try {
      if (isZstd) {
        outBuf = await zstdDecompress(bzIn);
      } else if (isBzip2) {
        const bz = spawn(`bunzip2`);
        bz.stdin.on("error", () => {});
        bz.stdin.write(bzIn);
        bz.stdin.end();
        outBuf = await buffer(bz.stdout);
      } else {
        return { data: null, error: "invalid meta archive format" };
      }
      if (!outBuf.length) {
        return { data: null, error: "empty decompressed meta" };
      }
      const message: any = CDOTAMatchMetadataFile.decode(outBuf);
      // This is encrypted in some way, see https://github.com/thedanill/dota_crypto (may require Dota plus subscription to request key)
      delete message.private_metadata;
      const end = Date.now();
      console.log("[METAPARSE] %dms", end - start);
      if (message) {
        // Count the number of meta parses
        redisCount("meta_parse");
      }
      return { data: message, error: null };
    } catch (e: any) {
      return { data: null, error: e?.message ?? String(e) };
    }
  };
  checkAvailable = () => {
    throw new Error("not implemented");
  };
}
