import { pathToFileURL } from "node:url";
import config from "../config.ts";
import clickhouse from "../svc/store/clickhouse.ts";
import redis from "../svc/store/redis.ts";
import { blobArchive, matchArchive } from "../svc/store/archive.ts";

// #1623: matches parsed around 2018-03-12 16:30 to 2018-03-14 03:00 UTC came out
// with an inflated killed map (3778001726 has a player with 47,627 neutral kills
// in a 32 minute game), so everything computed from it is off too. The replays
// are gone, so the real counts can't be recovered: this drops killed from the
// stored match and nulls the player_caches columns computed from it.
//
// Neutral kills count toward last hits, so a player_caches row with more neutral
// kills than last hits can't be right. Dry run unless --apply is passed:
// node dev/cleanInflatedKilled.ts 3777000000 3780500000 --apply

// player_caches columns that computeMatchData fills from killed
const KILLED_COLUMNS = ["neutral_kills", "tower_kills", "courier_kills"];

// player_caches is ordered by account_id, so filtering on match_id reads the
// whole table and needs more than the default 10 seconds
const SCAN_TIMEOUT_MS = 30 * 60 * 1000;

function affectedRows(from: number, to: number) {
  return `match_id >= ${from} AND match_id <= ${to} AND neutral_kills > last_hits`;
}

async function readBlob(
  archive: typeof blobArchive,
  key: string,
): Promise<any | null> {
  const buf = await archive.archiveGet(key);
  return buf ? JSON.parse(buf.toString()) : null;
}

// Old matches are usually in the match archive (with the api data merged in),
// but the separate parsed blob may still be around too
export async function cleanMatch(matchId: number, apply: boolean) {
  const blobs = [];
  for (const [archive, key] of [
    [matchArchive, String(matchId)],
    [blobArchive, `${matchId}_parsed`],
  ] as const) {
    const blob = await readBlob(archive, key);
    if (blob?.players?.some((p: any) => p.killed)) {
      blobs.push({ archive, key, blob });
    }
  }
  if (!apply) {
    return blobs.length;
  }
  for (const { archive, key, blob } of blobs) {
    blob.players.forEach((p: any) => delete p.killed);
    await archive.archivePut(key, Buffer.from(JSON.stringify(blob)));
  }
  if (config.ENABLE_MATCH_CACHE) {
    await redis?.del(`match:${matchId}`);
  }
  return blobs.length;
}

export async function cleanRange(from: number, to: number, apply: boolean) {
  const matches = await clickhouse.query<{ match_id: number; rows: number }>(
    `SELECT match_id, count() AS rows FROM player_caches WHERE ${affectedRows(from, to)} GROUP BY match_id ORDER BY match_id`,
    undefined,
    undefined,
    SCAN_TIMEOUT_MS,
  );
  let rows = 0;
  let blobs = 0;
  for (const match of matches) {
    rows += Number(match.rows);
    blobs += await cleanMatch(Number(match.match_id), apply);
  }
  // The blobs go first: once player_caches is cleared, a second run wouldn't
  // find these matches anymore.
  // player_caches is a CoalescingMergeTree, which keeps the last non-null value
  // of each column, so inserting nulls wouldn't clear anything. A mutation
  // does, and it keeps running on the server after this returns
  // (system.mutations shows its progress).
  if (apply && rows) {
    await clickhouse.exec(
      `ALTER TABLE player_caches UPDATE ${KILLED_COLUMNS.map((c) => `${c} = NULL`).join(", ")} WHERE ${affectedRows(from, to)}`,
    );
  }
  console.log(
    "%s matches with %s player_caches rows %s, %s blobs %s",
    matches.length,
    rows,
    apply ? "being cleared" : "to clear",
    blobs,
    apply ? "cleaned" : "to clean",
  );
  return { matches: matches.length, rows, blobs };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [from, to] = process.argv.slice(2, 4).map(Number);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !from) {
    console.log(
      "usage: node dev/cleanInflatedKilled.ts <from match_id> <to match_id> [--apply]",
    );
    process.exit(1);
  }
  await cleanRange(from, to, process.argv.includes("--apply"));
  process.exit(0);
}
