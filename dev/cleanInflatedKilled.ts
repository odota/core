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
// Reads an offline CSV of "account_id","match_id" rows, groups by match_id in
// ascending order, processes in batches, and saves the last processed match_id
// in Redis so interrupted runs resume cleanly.
//
// Dry run unless --apply is passed:
// node dev/cleanInflatedKilled.ts [cleanup.csv|url] --apply

// player_caches columns that computeMatchData fills from killed
const KILLED_COLUMNS = ["neutral_kills", "tower_kills", "courier_kills"];
const DEFAULT_CSV_URL =
  "https://github.com/user-attachments/files/35643940/cleanup.csv";
const MIN_MATCH_ID = 3777000000;
const MAX_MATCH_ID = 3780500000;
const BATCH_SIZE = 100;
const MAX_RETRIES = 100;
const CHECKPOINT_KEY = "clean_inflated_killed:last_match_id";

export type AffectedRow = {
  accountId: number;
  matchId: number;
};

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (e) {
      const delayMs = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      console.error(
        "[CLEAN] %s failed (attempt %s/%s):",
        label,
        attempt,
        MAX_RETRIES,
        e,
      );
      if (attempt === MAX_RETRIES) {
        throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`unreachable: ${label}`);
}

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
    if (
      Number.isSafeInteger(accountId) &&
      Number.isSafeInteger(matchId) &&
      matchId >= MIN_MATCH_ID &&
      matchId <= MAX_MATCH_ID
    ) {
      rows.push({ accountId, matchId });
    }
  }
  return rows;
}

async function loadCheckpoint(): Promise<number> {
  const raw = await redis.get(CHECKPOINT_KEY);
  const id = raw ? Number(raw) : -1;
  return Number.isSafeInteger(id) ? id : -1;
}

async function readBlob(
  archive: typeof blobArchive,
  key: string,
): Promise<any | null> {
  const buf = await withRetry(`archiveGet(${key})`, () =>
    archive.archiveGet(key),
  );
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
    const payload = Buffer.from(JSON.stringify(blob));
    await withRetry(`archivePut(${key})`, () => archive.archivePut(key, payload));
    console.log("[CLEAN] updated blob %s (match %s)", key, matchId);
  }
  if (config.ENABLE_MATCH_CACHE) {
    await redis?.del(`match:${matchId}`);
  }
  return blobs.length;
}

export async function cleanFromCsv(csvSource: string, apply: boolean) {
  const rows = await readCsv(csvSource);
  const accountsByMatch = new Map<number, number[]>();
  for (const r of rows) {
    let list = accountsByMatch.get(r.matchId);
    if (!list) {
      list = [];
      accountsByMatch.set(r.matchId, list);
    }
    list.push(r.accountId);
  }

  const allMatchIds = Array.from(accountsByMatch.keys()).sort((a, b) => a - b);
  const lastMatchId = await loadCheckpoint();
  const pendingMatchIds = allMatchIds.filter((id) => id > lastMatchId);
  const skippedMatches = allMatchIds.length - pendingMatchIds.length;

  console.log(
    "[CLEAN] loaded %s rows across %s unique matches (%s already done%s, %s remaining)",
    rows.length,
    allMatchIds.length,
    skippedMatches,
    lastMatchId > 0 ? ` up to ${lastMatchId}` : "",
    pendingMatchIds.length,
  );

  const setClause = KILLED_COLUMNS.map((c) => `${c} = NULL`).join(", ");
  const totalBatches = Math.ceil(pendingMatchIds.length / BATCH_SIZE);
  let totalBlobs = 0;

  for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
    const batchMatchIds = pendingMatchIds.slice(
      batchIdx * BATCH_SIZE,
      (batchIdx + 1) * BATCH_SIZE,
    );

    const counts = await Promise.all(
      batchMatchIds.map((matchId) => cleanMatch(matchId, apply)),
    );
    const batchBlobs = counts.reduce((sum, c) => sum + c, 0);
    totalBlobs += batchBlobs;

    // Collect all (account_id, match_id) rows for this batch of matches,
    // sorted by (account_id, match_id) to match player_caches ORDER BY
    const batchRows: AffectedRow[] = [];
    for (const matchId of batchMatchIds) {
      for (const accountId of accountsByMatch.get(matchId) ?? []) {
        batchRows.push({ accountId, matchId });
      }
    }
    batchRows.sort((a, b) => a.accountId - b.accountId || a.matchId - b.matchId);

    const lastMatch = batchMatchIds[batchMatchIds.length - 1];
    if (apply) {
      const tuples = batchRows
        .map((r) => `(${r.accountId}, ${r.matchId})`)
        .join(",");
      console.log(
        "[CLEAN] running ALTER TABLE player_caches UPDATE (%s rows across %s matches, batch %s/%s, up to match %s)",
        batchRows.length,
        batchMatchIds.length,
        batchIdx + 1,
        totalBatches,
        lastMatch,
      );
      await withRetry(`clickhouse ALTER batch ${batchIdx + 1}`, () =>
        clickhouse.exec(
          `ALTER TABLE player_caches UPDATE ${setClause} WHERE (account_id, match_id) IN (${tuples})`,
        ),
      );
      await redis.set(CHECKPOINT_KEY, String(lastMatch));
    }

    console.log(
      "[CLEAN] batch %s/%s: %s matches (%s rows), %s blobs %s (last match %s)",
      batchIdx + 1,
      totalBatches,
      batchMatchIds.length,
      batchRows.length,
      batchBlobs,
      apply ? "cleaned" : "to clean",
      lastMatch,
    );
  }

  console.log(
    "[CLEAN] done: %s matches (%s skipped), %s blobs %s",
    allMatchIds.length,
    skippedMatches,
    totalBlobs,
    apply ? "cleaned" : "to clean",
  );
  return {
    matches: allMatchIds.length,
    skippedMatches,
    rows: rows.length,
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
