// Fetches old matches from Steam API and writes to blob storage
import { blobArchive } from "../svc/store/archive.ts";
import { runInLoop } from "../svc/store/queue.ts";
import redis from "../svc/store/redis.ts";
import { SteamAPIUrls, getSteamAPIDataWithRetry } from "../svc/util/http.ts";
import { transformMatch } from "../svc/util/compute.ts";
import db from "../svc/store/db.ts";

const stop = Number(process.env.BACKFILL_END);

await runInLoop(async function backfill() {
  // This endpoint is limited to something like 1 request every 5 seconds
  // get progress from redis if available, if not, fallback to file
  let seqNum = 0;
  if (redis) {
    seqNum =
      Number(await redis.get("backfill:" + process.env.BACKFILL_START)) ||
      Number(process.env.BACKFILL_START);
  }
  if (seqNum > stop) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    process.exit(0);
  }
  // const begin = Date.now();
  const url = SteamAPIUrls.api_sequence({
    start_at_match_seq_num: seqNum,
    matches_requested: 100,
  });
  let data = null;
  data = await getSteamAPIDataWithRetry<MatchSequence>({
    url,
    proxy: true,
  });
  const resp =
    data && data.result && data.result.matches ? data.result.matches : [];
  console.log("[API] match_seq_num:%s, matches:%s", seqNum, resp.length);
  // write to blobstore, process the blob using same function as insertMatch
  for (let origMatch of resp) {
    // Check if match is in player_match_history table
    const { rows } = await db.query(
      "select match_id from player_match_history where match_id = $1 and retries >= 5;",
      [origMatch.match_id],
    );
    if (rows[0]) {
      const match = transformMatch(origMatch);
      console.log(match.match_id);
      await blobArchive.archivePut(
        match.match_id + "_api",
        Buffer.from(JSON.stringify(match)),
        true,
      );
    }
  }
  if (resp.length) {
    const nextSeqNum = resp[resp.length - 1].match_seq_num + 1;
    console.log("next_seq_num: %s", nextSeqNum);
    // Completed inserting matches on this page so update
    if (redis) {
      await redis.set(
        "backfill:" + process.env.BACKFILL_START,
        nextSeqNum.toString(),
      );
    }
  }
}, 0);
