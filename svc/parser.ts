/**
 * Processes a queue of parse jobs
 * The actual parsing is done by invoking the Java-based parser.
 * This produces an event stream (newline-delimited JSON)
 * Stream is run through a series of processors to count/aggregate it into a single object
 * This object is passed to insertMatch to persist the data into the database.
 * */
import config from "../config.ts";
import { addReliableJob, runReliableQueue } from "./store/queue.ts";
import { buildReplayUrl, isEvent, styleText } from "./util/utility.ts";
import redis, { redisCount } from "./store/redis.ts";
import { apiFetcher, gcFetcher, parsedFetcher } from "./fetcher/allFetchers.ts";
import { getPGroup } from "./util/pgroup.ts";
import db, { publishLog } from "./store/db.ts";
import { getParserCapacity } from "./util/registry.ts";
import { fromNow } from "./util/time.ts";

await runReliableQueue(
  "parse",
  Number(config.PARSER_PARALLELISM),
  parseProcessor,
  async () => {
    const cap = await getParserCapacity();
    return cap;
  },
);

async function parseProcessor([job]: ParseJob[], [metadata]: JobMetadata[]) {
  const start = Date.now();
  let apiTime = 0;
  let gcTime = 0;
  let parseTime = 0;
  try {
    redisCount("parser_job");
    await publishLog(
      String(metadata.jobId),
      styleText(
        "magenta",
        `Starting [job: ${metadata.jobId}] [match: ${job.match_id}] after ${Date.now() - Number(metadata.timestamp)}ms`,
      ),
    );
    const matchId = job.match_id;

    // Check if match is in safe integer range
    // Javascript supports up to 2^53 -1, although match IDs can go up to 2^63 - 1
    // If we want to handle values outside the range we'll need to use BigInt type in JS
    if (
      matchId > Number.MAX_SAFE_INTEGER ||
      matchId < Number.MIN_SAFE_INTEGER
    ) {
      await log("skip", "Match ID out of range");
      return true;
    }

    // Fetch the API data
    await publishLog(
      String(metadata.jobId),
      styleText("blue", `Fetching API data...`),
    );
    const apiStart = Date.now();
    // The pgroup is used to update player_caches on insert.
    // Since currently gcdata and parse data have no knowledge of anonymity, we pass it from API data
    let { data: apiMatch, error: apiError } = await apiFetcher.getOrFetchData(
      matchId,
      null,
    );
    if (apiError) {
      redisCount("request_api_fail");
      await log("fail", "API error: " + apiError);
      return false;
    }
    if (!apiMatch) {
      await log("fail", "Missing API data");
      return false;
    }
    const pgroup = getPGroup(apiMatch);
    if (!pgroup) {
      await log("fail", "Missing pgroup");
      return false;
    }
    apiTime = Date.now() - apiStart;
    await publishLog(
      String(metadata.jobId),
      styleText("green", `Fetched API data in ${apiTime}ms`),
    );

    const { leagueid, duration, pre_game_duration, start_time } = apiMatch;
    // if (!leagueid && Date.now() / 1000 - start_time > 30 * 24 * 60 * 60) {
    //   redisCount('oldparse');
    //   if (config.DISABLE_OLD_PARSE) {
    //     // Valve doesn't keep non-league replays for more than a few weeks.
    //     // Skip even attempting the parse if it's too old
    //     await log('skip');
    //     return true;
    //   }
    // }

    // Fetch the gcdata and construct a replay URL
    await publishLog(
      String(metadata.jobId),
      styleText("blue", `Fetching replay data...`),
    );
    const gcStart = Date.now();
    let gcMatch: GcData | null = null;
    while (!gcMatch) {
      if (await redis.get("noretry:" + matchId)) {
        // We can't get the GC data because it's blocked. Skip the parse.
        await log("skip", "Replay parse skipped (blocked GC data)");
        return true;
      }
      gcMatch = await gcFetcher.getData(matchId);
      if (!gcMatch) {
        // Try adding the job. It might already exist in queue but we can dedup it
        await addReliableJob(
          {
            name: "gcdata",
            data: {
              match_id: Number(matchId),
              reconcile: false,
            },
          },
          { priority: metadata.priority },
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    gcTime = Date.now() - gcStart;
    await publishLog(
      String(metadata.jobId),
      styleText("green", `Fetched replay data in ${gcTime}ms`),
    );

    if (isEvent(apiMatch)) {
      await queueReconcile(gcMatch, pgroup, "pmh_parsed");
      await log("skip", "Replay parse skipped (event match)");
      return true;
    }

    let url = buildReplayUrl(
      gcMatch.match_id,
      gcMatch.cluster,
      gcMatch.replay_salt,
    );

    await publishLog(
      String(metadata.jobId),
      styleText("blue", `Parsing replay...`),
    );
    const parseStart = Date.now();
    const { error: parseError, skipped } = await parsedFetcher.getOrFetchData(
      matchId,
      {
        start_time,
        duration,
        pre_game_duration,
        leagueid,
        pgroup,
        origin: job.origin,
        url,
        gcMatch,
      },
    );
    parseTime = Date.now() - parseStart;
    await publishLog(
      String(metadata.jobId),
      styleText("green", `Parsed replay in ${parseTime}ms`),
    );

    // Reconcile if last attempt (no more retries) or skipped or successful parse
    if (metadata.attempts === 0 || !parseError) {
      await queueReconcile(gcMatch, pgroup, "pmh_parsed");
    }

    if (parseError) {
      console.log("[PARSER] %s: %s", matchId, parseError);
      await log("fail", parseError);
      return false;
    }

    if (skipped) {
      await log("skip", "Replay parse skipped (already parsed)");
      return true;
    }

    // Log successful parse and timing
    await log("success");
    return true;
  } catch (e: any) {
    await log("crash", e?.message);
    // Rethrow the exception
    throw e;
  }

  async function log(
    type: "fail" | "crash" | "success" | "skip",
    displayMsg?: string | null,
  ) {
    const end = Date.now();
    const colors: Record<typeof type, "yellow" | "red" | "green" | "gray"> = {
      fail: "yellow",
      crash: "red",
      success: "green",
      skip: "gray",
    };
    const message = styleText(
      colors[type],
      `[${new Date().toISOString()}] [parser] [${type}: ${
        end - start
      }ms] [api: ${apiTime}ms] [gcdata: ${gcTime}ms] [parse: ${parseTime}ms] [queued: ${fromNow(
        metadata.timestamp,
      )}] [pri: ${metadata.priority}] [att: ${metadata.attempts}] ${
        job.match_id
      } ${displayMsg ?? ""}`,
    );
    await publishLog("parsed", message);
    await publishLog(
      String(metadata.jobId),
      styleText(
        colors[type],
        `[${type}] Finished [job: ${metadata.jobId}] [match: ${
          job.match_id
        }] in ${end - start}ms ${displayMsg ?? ""}`,
      ),
    );
    console.log(message);
    if (type === "fail") {
      redisCount("parser_fail");
    } else if (type === "crash") {
      redisCount("parser_crash");
    } else if (type === "skip") {
      redisCount("parser_skip");
    }
  }
}

export async function queueReconcile(
  gcMatch: GcData | null,
  pgroup: PGroup,
  metricName: MetricName,
) {
  if (gcMatch) {
    await Promise.all(
      gcMatch.players
        .filter((p) =>
          metricName === "pmh_gcdata"
            ? !Boolean(pgroup[p.player_slot]?.account_id)
            : true,
        )
        .map(async (p) => {
          if (p.account_id) {
            const { rows } = await db.query(
              "INSERT INTO player_match_history(account_id, match_id, player_slot) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING *",
              [p.account_id, gcMatch.match_id, p.player_slot],
            );
            if (rows.length > 0) {
              redisCount(metricName);
            }
          }
        }),
    );
  }
}
