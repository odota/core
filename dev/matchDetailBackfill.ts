import { loadEnvFile } from "node:process";
import db from "../svc/store/db.ts";
import { redisCount } from "../svc/store/redis.ts";
import { insertMatch } from "../svc/util/insert.ts";
import { SteamAPIUrls, getSteamAPIDataWithRetry } from "../svc/util/http.ts";

try {
  loadEnvFile();
} catch {}

if (!process.env.STRATZ_TOKEN) {
  throw new Error("STRATZ_TOKEN is required");
}

const STRATZ_BATCH_SIZE = 25;
const MAX_RETRIES = 5;

async function fetchSeqNumsBatch(
  batch: number[],
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  const fields = batch
    .map((id, idx) => `m${idx}: match(id: ${id}) { id sequenceNum }`)
    .join("\n  ");
  const query = `query SeqNums {\n  ${fields}\n}`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      redisCount("external");
      const resp = await fetch("https://api.stratz.com/graphql", {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: {
          "content-type": "application/json",
          "user-agent": "STRATZ_API",
          "graphql-require-preflight": "1",
          authorization: "Bearer " + process.env.STRATZ_TOKEN,
        },
        body: JSON.stringify({ query, operationName: "SeqNums" }),
      });
      if (!resp.ok) {
        const text = await resp.text();
        const retryAfter = Number(resp.headers.get("retry-after"));
        const delayMs =
          !Number.isNaN(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(30000, 2000 * 2 ** (attempt - 1));
        console.error(
          "[STRATZ] API error (%s) attempt %s/%s: %s",
          resp.status,
          attempt,
          MAX_RETRIES,
          text,
        );
        if (attempt < MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        return result;
      }
      const json: {
        data?: Record<string, { id: number; sequenceNum?: number } | null>;
        errors?: any[];
      } = await resp.json();
      if (json.errors?.length) {
        console.error("[STRATZ] GraphQL errors:", json.errors);
      }
      if (json.data) {
        for (const match of Object.values(json.data)) {
          if (match?.id && match.sequenceNum) {
            result.set(Number(match.id), Number(match.sequenceNum));
          }
        }
      }
      return result;
    } catch (e) {
      const delayMs = Math.min(30000, 2000 * 2 ** (attempt - 1));
      console.error(
        "[STRATZ] fetch error attempt %s/%s:",
        attempt,
        MAX_RETRIES,
        e,
      );
      if (attempt < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  return result;
}

const startMatchId = process.argv[2] ? Number(process.argv[2]) : null;
if (startMatchId !== null && (!Number.isInteger(startMatchId) || startMatchId <= 0)) {
  throw new Error(`Invalid start match_id: ${process.argv[2]}`);
}

const client = await db.connect();
let rows: { match_id: number }[];
try {
  await client.query("SET statement_timeout = 0");
  ({ rows } = await client.query<{ match_id: number }>(
    startMatchId !== null
      ? "SELECT DISTINCT match_id FROM player_match_history WHERE retries >= 10 AND match_id <= $1 ORDER BY match_id DESC"
      : "SELECT DISTINCT match_id FROM player_match_history WHERE retries >= 10 ORDER BY match_id DESC",
    startMatchId !== null ? [startMatchId] : [],
  ));
} finally {
  client.release();
}
const matchIds = rows.map((r) => Number(r.match_id));
console.log(
  "[BACKFILL] found %s unique matches with retries >= 10%s",
  matchIds.length,
  startMatchId !== null ? ` (<= ${startMatchId})` : "",
);

let succeeded = 0;
let failed = 0;
let noSeqNum = 0;

for (let i = 0; i < matchIds.length; i += STRATZ_BATCH_SIZE) {
  const batch = matchIds.slice(i, i + STRATZ_BATCH_SIZE);
  const seqNumMap = await fetchSeqNumsBatch(batch);
  noSeqNum += batch.length - seqNumMap.size;
  console.log(
    "[STRATZ] batch %s-%s/%s: got %s/%s seqNums",
    i + 1,
    Math.min(i + STRATZ_BATCH_SIZE, matchIds.length),
    matchIds.length,
    seqNumMap.size,
    batch.length,
  );
  for (const [matchId, seqNum] of seqNumMap.entries()) {
    console.log("[BACKFILL] fetching match %s (seqNum %s)", matchId, seqNum);
    let ok = false;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const url = SteamAPIUrls.api_sequence({
          start_at_match_seq_num: seqNum,
          matches_requested: 1,
        });
        const body = await getSteamAPIDataWithRetry<MatchSequence>({
          url,
          proxy: true,
        });
        const match = body.result?.matches?.find(
          (m) => m.match_id === matchId,
        );
        if (match) {
          await insertMatch(match, { type: "api" });
          succeeded += 1;
          ok = true;
        } else {
          console.log(
            "[BACKFILL] match %s not found at seqNum %s",
            matchId,
            seqNum,
          );
        }
        break;
      } catch (e) {
        const delayMs = Math.min(30000, 2000 * 2 ** (attempt - 1));
        console.error(
          "[BACKFILL] failed match %s attempt %s/%s:",
          matchId,
          attempt,
          MAX_RETRIES,
          e,
        );
        if (attempt < MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    if (!ok) {
      failed += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

console.log(
  "[BACKFILL] done: %s succeeded, %s failed, %s had no seqNum",
  succeeded,
  failed,
  noSeqNum,
);
process.exit(0);
