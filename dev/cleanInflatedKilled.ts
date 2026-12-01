import fs from "node:fs";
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
// kills than last hits can't be right. Finding those rows scans all of
// player_caches, which is too slow to run from here, so the list comes from a
// CSV exported offline with
//   SELECT account_id, match_id FROM player_caches WHERE neutral_kills > last_hits
// Only matches inside the given range are cleaned: the export also has a few
// thousand matches from other years where the counts are just off by a few, not
// inflated.
//
// Progress is saved to <csv>.progress after each match, so an interrupted run
// picks up where it stopped. Dry run unless --apply is passed:
// node dev/cleanInflatedKilled.ts cleanup.csv 3777000000 3780500000 --apply

// player_caches columns that computeMatchData fills from killed
const KILLED_COLUMNS = ["neutral_kills", "tower_kills", "courier_kills"];

function affectedRows(from: number, to: number) {
  return `match_id >= ${from} AND match_id <= ${to} AND neutral_kills > last_hits`;
}

// Unique match ids from the CSV that fall inside the range, in ascending order
export function readMatchIds(csv: string, from: number, to: number) {
  const [header, ...lines] = csv.split(/\r?\n/);
  const column = header
    .split(",")
    .map((c) => c.replace(/"/g, "").trim())
    .indexOf("match_id");
  if (column === -1) {
    throw new Error("the CSV has no match_id column");
  }
  const ids = new Set<number>();
  for (const line of lines) {
    const id = Number(line.split(",")[column]?.replace(/"/g, ""));
    if (line && id >= from && id <= to) {
      ids.add(id);
    }
  }
  return [...ids].sort((a, b) => a - b);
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

export async function cleanFromCsv(
  csvPath: string,
  from: number,
  to: number,
  apply: boolean,
) {
  const matchIds = readMatchIds(fs.readFileSync(csvPath, "utf8"), from, to);
  const progressPath = `${csvPath}.progress`;
  // The last match_id whose blobs are done. Only --apply runs save it, a dry
  // run always goes through the whole list.
  const done =
    apply && fs.existsSync(progressPath)
      ? Number(fs.readFileSync(progressPath, "utf8"))
      : 0;
  const pending = matchIds.filter((id) => id > done);
  if (done) {
    console.log(
      "resuming after match %s, %s of %s matches left",
      done,
      pending.length,
      matchIds.length,
    );
  }
  let blobs = 0;
  for (const [i, matchId] of pending.entries()) {
    blobs += await cleanMatch(matchId, apply);
    if (apply) {
      fs.writeFileSync(progressPath, String(matchId));
    }
    if ((i + 1) % 1000 === 0) {
      console.log("%s/%s matches, %s blobs", i + 1, pending.length, blobs);
    }
  }
  // player_caches is a CoalescingMergeTree, which keeps the last non-null value
  // of each column, so inserting nulls wouldn't clear anything. A mutation
  // does, and it keeps running on the server after this returns
  // (system.mutations shows its progress). It only goes out once every blob is
  // done, and running it again after it finished matches no rows.
  if (apply && matchIds.length) {
    await clickhouse.exec(
      `ALTER TABLE player_caches UPDATE ${KILLED_COLUMNS.map((c) => `${c} = NULL`).join(", ")} WHERE ${affectedRows(from, to)}`,
    );
  }
  console.log(
    "%s matches in range, %s blobs %s%s",
    matchIds.length,
    blobs,
    apply ? "cleaned" : "to clean",
    apply && matchIds.length ? ", player_caches mutation sent" : "",
  );
  return { matches: matchIds.length, pending: pending.length, blobs };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const csvPath = process.argv[2];
  const [from, to] = process.argv.slice(3, 5).map(Number);
  if (
    !csvPath ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    !from
  ) {
    console.log(
      "usage: node dev/cleanInflatedKilled.ts <csv> <from match_id> <to match_id> [--apply]",
    );
    process.exit(1);
  }
  await cleanFromCsv(csvPath, from, to, process.argv.includes("--apply"));
  process.exit(0);
}
