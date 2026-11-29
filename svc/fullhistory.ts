// Processes a queue of full history/refresh requests for players
import config from "../config.ts";
import db from "./store/db.ts";
import { addReliableJob, runReliableQueue } from "./store/queue.ts";
import { getPlayerMatches } from "./util/buildPlayer.ts";
import { redisCount } from "./store/redis.ts";
import { SteamAPIUrls, getSteamAPIDataWithRetry } from "./util/http.ts";
import { PRIORITY } from "./util/priority.ts";
import { apiFetcher } from "./fetcher/allFetchers.ts";
import { insertMatch } from "./util/insert.ts";

let lastFullBackfillTime = 0;

// Approximately 5 req/sec limit per apiHost
// Short fullhistory uses 1 req, long 5 req, some percentage will need to query for up to 500 matches
await runReliableQueue(
  "fhQueue",
  Number(config.FULLHISTORY_PARALLELISM) || 1,
  processFullHistory,
  // Currently not using proxy so don't need to throttle capacity
  // async () => redis.zcard('registry:proxy') * 5,
);

async function processFullHistory(
  [job]: FullHistoryJob[],
  [metadata]: JobMetadata[],
) {
  const player = job;
  if (
    Number(player.account_id) === 0 ||
    Number.isNaN(Number(player.account_id))
  ) {
    return true;
  }

  const start = Date.now();
  // Map of match_id -> player_slot
  const matchesToProcess = new Map<number, number>();
  let isMatchDataDisabled: boolean | null = null;
  let url = SteamAPIUrls.api_history({
    account_id: player.account_id,
    matches_requested: 100,
  });
  // Fetch 1-5 pages of matches for the player
  while (true) {
    let body = await getSteamAPIDataWithRetry<MatchHistory>({
      url,
      proxy: true,
    });
    // check for specific error code if user had a private account
    if (body?.result?.status === 15) {
      console.log("player %s disabled match history", player.account_id);
      isMatchDataDisabled = true;
      break;
    } else if (body?.result?.matches) {
      isMatchDataDisabled = false;
    }
    const resp = body.result.matches;
    let nextId = 0;
    resp.forEach((match) => {
      const playerSlot =
        match.players.find((p) => p.account_id === player.account_id)
          ?.player_slot ?? null;
      if (playerSlot != null) {
        matchesToProcess.set(match.match_id, playerSlot);
      }
      nextId = match.match_id;
    });
    const rem = body.result.results_remaining;
    if (rem === 0 || resp.length === 0) {
      // Stop here if we only want one page/100 matches (short history)
      // As of March 2025 high level matches are removed from results but still counted in results_remaining
      // no more pages
      break;
    }
    // paginate through to max 500 games if necessary with start_at_match_id=
    url = SteamAPIUrls.api_history({
      account_id: player.account_id,
      matches_requested: 100,
      start_at_match_id: nextId - 1,
    });
  }

  const doFullBackfill = Boolean(
    player.full_backfill && process.env.STRATZ_TOKEN && !isMatchDataDisabled,
  );
  const existingMatchIds = new Set<number>();
  if (matchesToProcess.size > 0 || doFullBackfill) {
    // check what matches the player is already associated with
    const docs =
      (await getPlayerMatches(player.account_id, {
        project: ["match_id"],
      })) ?? [];
    for (let doc of docs) {
      existingMatchIds.add(doc.match_id);
    }
  }

  if (matchesToProcess.size > 0) {
    const origCount = matchesToProcess.size;
    // iterate through db results, delete match_id key if this player has this match already
    // will re-request and update matches where this player was previously anonymous
    for (let matchId of existingMatchIds) {
      matchesToProcess.delete(matchId);
    }
    console.log(
      "%s: %s matches found, diffing %s from db, %s to add",
      player.account_id,
      origCount,
      existingMatchIds.size,
      matchesToProcess.size,
    );
    for (const [matchId, playerSlot] of matchesToProcess.entries()) {
      // Note: If an account ID shows up here that player is not anonymous anymore (could update fh_unavailable for other players)
      // Log the match IDs we should reconcile, we can query our own DB for data
      const { rows } = await db.query(
        "INSERT INTO player_match_history(account_id, match_id, player_slot) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING *",
        [player.account_id, matchId, playerSlot],
      );
      if (rows?.length) {
        redisCount("pmh_fullhistory");
      }
    }
  }

  if (doFullBackfill) {
    const now = Date.now();
    if (now - lastFullBackfillTime >= 1000) {
      lastFullBackfillTime = now;
      await discoverMatchesFromStratz(player.account_id, existingMatchIds);
    } else {
      console.log(
        "[FULLHISTORY] skipping full_backfill for %s (rate limited)",
        player.account_id,
      );
    }
  }
  if (isMatchDataDisabled != null) {
    player.fh_unavailable = isMatchDataDisabled;
  }
  await updatePlayer(player);
  const end = Date.now();
  console.log(
    "doFullHistory[%s] %s: %dms",
    metadata.i,
    player.account_id.toString(),
    end - start,
  );
  return true;
}

async function discoverMatchesFromStratz(
  accountId: number,
  existingMatchIds: Set<number>,
) {
  let last: number | undefined;
  let queued = 0;
  try {
    while (true) {
      redisCount("external");
      const resp = await fetch("https://api.stratz.com/graphql", {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: {
          "content-type": "application/json",
          "user-agent": "STRATZ_API",
          "graphql-require-preflight": "1",
          authorization: "Bearer " + process.env.STRATZ_TOKEN,
        },
        body: JSON.stringify({
          query: `query PlayerHistory { player(steamAccountId: ${accountId}) { matches(request: { take: 100, before: ${last ?? Number.MAX_SAFE_INTEGER} }) { id sequenceNum } } }`,
          operationName: "PlayerHistory",
        }),
      });
      if (!resp.ok) {
        console.log(
          "[FULLHISTORY] Stratz error for %s: %s",
          accountId,
          resp.status,
        );
        break;
      }
      const result: {
        data?: {
          player?: { matches?: { id: number; sequenceNum?: number }[] };
        };
      } = await resp.json();
      const matches = result?.data?.player?.matches ?? [];
      if (!matches.length) {
        break;
      }
      for (const r of matches) {
        if (!existingMatchIds.has(r.id)) {
          let apiData = await apiFetcher.getData(r.id);
          if (!apiData) {
            redisCount("fullhistory_missing_api");
            if (r.sequenceNum) {
              const seqUrl = SteamAPIUrls.api_sequence({
                start_at_match_seq_num: r.sequenceNum,
                matches_requested: 1,
              });
              const seqBody = await getSteamAPIDataWithRetry<MatchSequence>({
                url: seqUrl,
                proxy: true,
              });
              const seqMatch = seqBody.result?.matches?.find(
                (m) => m.match_id === r.id,
              );
              if (seqMatch) {
                await insertMatch(seqMatch, { type: "api" });
                apiData = seqMatch;
              }
            }
          }
          if (apiData) {
            await addReliableJob(
              { name: "parse", data: { match_id: r.id } },
              { priority: PRIORITY.AUTO_DEFAULT },
            );
            queued += 1;
          }
        }
        last = r.id;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch (e) {
    console.log("[FULLHISTORY] Stratz discovery failed for %s:", accountId, e);
  }
  console.log(
    "[FULLHISTORY] Stratz queued %s parse jobs for %s",
    queued,
    accountId,
  );
}

async function updatePlayer(player: FullHistoryJob) {
  // done with this player, update
  await db.query(
    "UPDATE players SET full_history_time = $1, fh_unavailable = $2 WHERE account_id = $3",
    [new Date(), player.fh_unavailable, player.account_id],
  );
  redisCount("fullhistory");
}
