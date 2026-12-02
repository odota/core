import fs from "node:fs";
import { Readable } from "node:stream";
import readline from "node:readline";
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
// Reads an offline CSV of "account_id","match_id" rows, processes in batches,
// and saves the last processed "account_id:match_id" in Redis so interrupted
// runs resume cleanly.
//
// Dry run unless --apply is passed:
// node dev/cleanInflatedKilled.ts [cleanup.csv|url] --apply

// player_caches columns that computeMatchData fills from killed
const KILLED_COLUMNS = ["neutral_kills", "tower_kills", "courier_kills"];
const DEFAULT_CSV_URL =
  "https://github.com/user-attachments/files/35643940/cleanup.csv";
const BATCH_SIZE = 200;
const CHECKPOINT_KEY = "clean_inflated_killed:last";

export type AffectedRow = {
  accountId: number;
  matchId: number;
};

async function readCsv(csvSource: string): Promise<AffectedRow[]> {
  let input: NodeJS.ReadableStream;
  if (/^https?:\/\//.test(csvSource)) {
    const resp = await fetch(csvSource);
    if (!resp.ok || !resp.body) {
      throw new Error(`Failed to fetch CSV (${resp.status}): ${csvSource}`);
    }
    input = Readable.fromWeb(resp.body as any);
  } else {
    input = fs.createReadStream(csvSource, "utf8");
  }
  const rows: AffectedRow[] = [];
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith('"account_id"') ||
      line.startsWith("account_id")
    ) {
      continue;
    }
    const [rawAcc, rawMatch] = line.replace(/"/g, "").split(",");
    const accountId = Number(rawAcc);
    const matchId = Number(rawMatch);
    if (Number.isSafeInteger(accountId) && Number.isSafeInteger(matchId)) {
      rows.push({ accountId, matchId });
    }
  }
  return rows;
}

async function loadCheckpoint(): Promise<AffectedRow | null> {
  const raw = await redis.get(CHECKPOINT_KEY);
  if (!raw) {
    return null;
  }
  const [rawAcc, rawMatch] = raw.split(":");
  const accountId = Number(rawAcc);
  const matchId = Number(rawMatch);
  if (!Number.isSafeInteger(accountId) || !Number.isSafeInteger(matchId)) {
    return null;
  }
  return { accountId, matchId };
}

function isAfter(row: AffectedRow, checkpoint: AffectedRow | null): boolean {
  if (!checkpoint) {
    return true;
  }
  return (
    row.accountId > checkpoint.accountId ||
    (row.accountId === checkpoint.accountId && row.matchId > checkpoint.matchId)
  );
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
    for (const { key } of blobs) {
      console.log("[CLEAN] dry-run blob %s (match %s)", key, matchId);
    }
    return blobs.length;
  }
  for (const { archive, key, blob } of blobs) {
    blob.players.forEach((p: any) => delete p.killed);
    await archive.archivePut(key, Buffer.from(JSON.stringify(blob)));
    console.log("[CLEAN] updated blob %s (match %s)", key, matchId);
  }
  if (config.ENABLE_MATCH_CACHE) {
    await redis?.del(`match:${matchId}`);
  }
  return blobs.length;
}

export async function cleanFromCsv(csvPath: string, apply: boolean) {
  const rows = await readCsv(csvPath);
  // Sort by (accountId, matchId) to match player_caches ORDER BY (account_id, match_id)
  rows.sort((a, b) => a.accountId - b.accountId || a.matchId - b.matchId);

  const checkpoint = await loadCheckpoint();
  const pendingRows = rows.filter((r) => isAfter(r, checkpoint));
  const skippedRows = rows.length - pendingRows.length;

  console.log(
    "[CLEAN] loaded %s rows (%s already done%s, %s remaining)",
    rows.length,
    skippedRows,
    checkpoint ? ` up to ${checkpoint.accountId}:${checkpoint.matchId}` : "",
    pendingRows.length,
  );

  const setClause = KILLED_COLUMNS.map((c) => `${c} = NULL`).join(", ");
  const cleanedMatchIds = new Set<number>();
  const totalBatches = Math.ceil(pendingRows.length / BATCH_SIZE);
  let totalBlobs = 0;

  for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
    const batch = pendingRows.slice(
      batchIdx * BATCH_SIZE,
      (batchIdx + 1) * BATCH_SIZE,
    );
    const batchMatchIds = Array.from(
      new Set(
        batch
          .map((r) => r.matchId)
          .filter((id) => !cleanedMatchIds.has(id)),
      ),
    );

    let batchBlobs = 0;
    for (const matchId of batchMatchIds) {
      batchBlobs += await cleanMatch(matchId, apply);
      cleanedMatchIds.add(matchId);
    }
    totalBlobs += batchBlobs;

    // player_caches is a CoalescingMergeTree, which keeps the last non-null value
    // of each column, so inserting nulls wouldn't clear anything. Batch ALTER TABLE
    // UPDATE by (account_id, match_id) so ClickHouse uses the primary key index.
    if (apply) {
      const tuples = batch
        .map((r) => `(${r.accountId}, ${r.matchId})`)
        .join(",");
      const last = batch[batch.length - 1];
      console.log(
        "[CLEAN] running ALTER TABLE player_caches UPDATE (%s rows, batch %s/%s, up to %s:%s)",
        batch.length,
        batchIdx + 1,
        totalBatches,
        last.accountId,
        last.matchId,
      );
      await clickhouse.exec(
        `ALTER TABLE player_caches UPDATE ${setClause} WHERE (account_id, match_id) IN (${tuples})`,
      );
      await redis.set(CHECKPOINT_KEY, `${last.accountId}:${last.matchId}`);
    }

    console.log(
      "[CLEAN] batch %s/%s: %s rows, %s blobs %s",
      batchIdx + 1,
      totalBatches,
      batch.length,
      batchBlobs,
      apply ? "cleaned" : "to clean",
    );
  }

  console.log(
    "[CLEAN] done: %s rows (%s skipped), %s blobs %s",
    rows.length,
    skippedRows,
    totalBlobs,
    apply ? "cleaned" : "to clean",
  );
  return {
    rows: rows.length,
    skippedRows,
    blobs: totalBlobs,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const csvSource = args.find((a) => !a.startsWith("--")) ?? DEFAULT_CSV_URL;
  const apply = args.includes("--apply");
  await cleanFromCsv(csvSource, apply);
  process.exit(0);
}
