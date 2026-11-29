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

async function fetchSeqNumsFromStratz(
  matchIds: number[],
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  for (let i = 0; i < matchIds.length; i += STRATZ_BATCH_SIZE) {
    const batch = matchIds.slice(i, i + STRATZ_BATCH_SIZE);
    const fields = batch
      .map((id, idx) => `m${idx}: match(id: ${id}) { id sequenceNum }`)
      .join("\n  ");
    const query = `query SeqNums {\n  ${fields}\n}`;
    redisCount("external");
    const resp = await fetch("https://api.stratz.com/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "STRATZ_API",
        "graphql-require-preflight": "1",
        authorization: "Bearer " + process.env.STRATZ_TOKEN,
      },
      body: JSON.stringify({ query, operationName: "SeqNums" }),
    });
    if (!resp.ok) {
      throw new Error(
        `Stratz API error (${resp.status}): ${await resp.text()}`,
      );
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
    console.log(
      "[STRATZ] fetched batch %s-%s/%s (%s seqNums found so far)",
      i + 1,
      Math.min(i + STRATZ_BATCH_SIZE, matchIds.length),
      matchIds.length,
      result.size,
    );
    if (i + STRATZ_BATCH_SIZE < matchIds.length) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  return result;
}

const client = await db.connect();
let rows: { match_id: number }[];
try {
  await client.query("SET statement_timeout = 0");
  ({ rows } = await client.query<{ match_id: number }>(
    "SELECT DISTINCT match_id FROM player_match_history WHERE retries >= 10 ORDER BY match_id DESC",
  ));
} finally {
  client.release();
}
const matchIds = rows.map((r) => Number(r.match_id));
console.log(
  "[BACKFILL] found %s unique matches with retries >= 10",
  matchIds.length,
);

const seqNumMap = await fetchSeqNumsFromStratz(matchIds);
console.log(
  "[BACKFILL] got sequence numbers for %s/%s matches",
  seqNumMap.size,
  matchIds.length,
);

let succeeded = 0;
let failed = 0;
for (const [matchId, seqNum] of seqNumMap.entries()) {
  console.log("[BACKFILL] fetching match %s (seqNum %s)", matchId, seqNum);
  try {
    const url = SteamAPIUrls.api_sequence({
      start_at_match_seq_num: seqNum,
      matches_requested: 1,
    });
    const body = await getSteamAPIDataWithRetry<MatchSequence>({
      url,
      proxy: true,
    });
    const match = body.result?.matches?.find((m) => m.match_id === matchId);
    if (match) {
      await insertMatch(match, { type: "api" });
      succeeded += 1;
    } else {
      failed += 1;
      console.log(
        "[BACKFILL] match %s not found at seqNum %s",
        matchId,
        seqNum,
      );
    }
  } catch (e) {
    failed += 1;
    console.log("[BACKFILL] failed match %s:", matchId, e);
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

console.log(
  "[BACKFILL] done: %s succeeded, %s failed, %s had no seqNum",
  succeeded,
  failed,
  matchIds.length - seqNumMap.size,
);
process.exit(0);
