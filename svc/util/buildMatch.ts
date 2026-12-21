import { heroes } from "dotaconstants";
import config from "../../config.ts";
import {
  annotateFirstbloodVictim,
  computeMatchData,
  estimatePositions,
} from "./compute.ts";
import { averageMedal, buildReplayUrl, isTurbo } from "./utility.ts";
import redis, { redisCount } from "../store/redis.ts";
import db from "../store/db.ts";
import {
  benchmarks,
  countBucketsAtOrBelow,
  getBenchmarkBucketKeys,
  getSortedBuckets,
} from "./benchmarksUtil.ts";
import * as allFetchers from "../fetcher/allFetchers.ts";
import { getMatchBlob } from "./getMatchBlob.ts";
import { getStartOfBlockMinutes } from "./time.ts";
import { getMatchRankTier } from "./queries.ts";
import { isContributor } from "../../CONTRIBUTORS.ts";

const { metaFetcher } = allFetchers;

function extendPlayerData(
  player: Player | ParsedPlayer,
  match: Match | ParsedMatch,
): Player | ParsedPlayer {
  // NOTE: This adds match specific properties into the player object, which leads to some unnecessary duplication in the output
  // We do this right now to allow computeMatchData to work properly
  const p: Partial<ParsedPlayerMatch> = {
    ...player,
    radiant_win: match.radiant_win,
    start_time: match.start_time,
    duration: match.duration,
    cluster: match.cluster,
    lobby_type: match.lobby_type,
    game_mode: match.game_mode,
    is_contributor: Boolean(
      player.account_id && isContributor(player.account_id),
    ),
  };
  computeMatchData(p as ParsedPlayerMatch, match);
  // Note: Type is bad here, we're adding properties that shouldn't be there but changing will affect external API
  return p as Player | ParsedPlayer;
}

type ProMatchInfo = {
  radiant_team?: any;
  dire_team?: any;
  league?: any;
  series_id?: number;
  series_type?: number;
  replay_salt?: number;
};

async function getProMatchInfo(match: Match): Promise<ProMatchInfo> {
  const [resultRes, leagueRes, radiantTeamRes, direTeamRes] = await Promise.all([
    match.leagueid
      ? db.query(
          "SELECT series_id, series_type, replay_salt FROM matches WHERE match_id = $1",
          [match.match_id],
        )
      : undefined,
    match.leagueid
      ? db.query("SELECT * FROM leagues WHERE leagueid = $1", [match.leagueid])
      : undefined,
    "radiant_team_id" in match
      ? db.query("SELECT * FROM teams WHERE team_id = $1", [
          match.radiant_team_id,
        ])
      : undefined,
    "dire_team_id" in match
      ? db.query("SELECT * FROM teams WHERE team_id = $1", [match.dire_team_id])
      : undefined,
  ]);
  const result = resultRes?.rows[0];
  const league = leagueRes?.rows[0];
  const radiantTeam = radiantTeamRes?.rows[0];
  const direTeam = direTeamRes?.rows[0];
  const final: ProMatchInfo = {};
  if (result) {
    final.series_id = result.series_id;
    final.series_type = result.series_type;
    final.replay_salt = result.replay_salt;
  }
  if (league) {
    final.league = league;
  }
  if (radiantTeam) {
    final.radiant_team = radiantTeam;
  }
  if (direTeam) {
    final.dire_team = direTeam;
  }
  return final;
}

/**
 * Adds benchmark data to the players in a match
 * */
export async function getPlayerBenchmarks(
  m: Match,
  bracketOverride?: number | null,
) {
  const turbo = isTurbo(m);
  // Bracket 1-8 from the average rank of the players, matching what the
  // write side does in counts.ts (turbo only has global benchmarks)
  let bracket: number | null;
  if (turbo) {
    bracket = null;
  } else if (bracketOverride !== undefined) {
    bracket = bracketOverride;
  } else {
    const { avg } = await getMatchRankTier(db, m.players);
    bracket = avg ? Math.floor(avg / 10) : null;
  }

  const retention = Number(config.BENCHMARK_RETENTION_MINUTES);
  const prevEpoch = getStartOfBlockMinutes(retention, -1);
  const currEpoch = getStartOfBlockMinutes(retention, 0);
  const turboSuffix = turbo ? "turbo" : "";
  const metricNames = Object.keys(benchmarks);

  type Entry = {
    playerIdx: number;
    metric: string;
    prevKey: string;
    currKey: string;
    raw: number | undefined;
    hasRaw: boolean;
    key: string;
    card: number;
    bucketKeys: [prevKey: string, currKey: string] | null;
    bucketKey: string;
  };

  const results: Record<
    string,
    { raw?: number; pct?: number; pct_bracket?: number }
  >[] = m.players.map(() => ({}));
  const entries: Entry[] = [];

  const cardPipe = redis.pipeline();
  for (let i = 0; i < m.players.length; i += 1) {
    const p = m.players[i];
    for (const metric of metricNames) {
      const prevKey = [
        "benchmarks",
        prevEpoch,
        metric,
        p.hero_id,
        turboSuffix,
      ].join(":");
      const currKey = [
        "benchmarks",
        currEpoch,
        metric,
        p.hero_id,
        turboSuffix,
      ].join(":");
      const raw = benchmarks[metric](m, p);
      results[i][metric] = { raw };
      const hasRaw =
        raw !== undefined && raw !== null && !Number.isNaN(Number(raw));
      entries.push({
        playerIdx: i,
        metric,
        prevKey,
        currKey,
        raw,
        hasRaw,
        key: prevKey,
        card: 0,
        bucketKeys: bracket
          ? getBenchmarkBucketKeys(metric, p.hero_id, bracket, null)
          : null,
        bucketKey: "",
      });
      cardPipe.zcard(prevKey);
      cardPipe.zcard(currKey);
      if (bracket) {
        cardPipe.exists(entries[entries.length - 1].bucketKeys![0]);
      }
    }
  }

  const cardRes = await cardPipe.exec();
  const countPipe = redis.pipeline();
  const countEntries: Entry[] = [];

  const cardStride = bracket ? 3 : 2;
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    const prevCard = Number(cardRes?.[idx * cardStride]?.[1] ?? 0);
    const currCard = Number(cardRes?.[idx * cardStride + 1]?.[1] ?? 0);
    if (entry.bucketKeys) {
      const prevBuckets = Number(cardRes?.[idx * cardStride + 2]?.[1] ?? 0);
      entry.bucketKey = entry.bucketKeys[prevBuckets ? 0 : 1];
    }
    if (prevCard > 0) {
      entry.key = entry.prevKey;
      entry.card = prevCard;
    } else {
      entry.key = entry.currKey;
      entry.card = currCard;
    }
    if (entry.hasRaw) {
      countEntries.push(entry);
      countPipe.zcount(entry.key, "0", entry.raw!);
      if (bracket) {
        countPipe.hgetall(entry.bucketKey);
      }
    }
  }

  if (countEntries.length > 0) {
    const countRes = await countPipe.exec();
    const stride = bracket ? 2 : 1;
    for (let idx = 0; idx < countEntries.length; idx += 1) {
      const entry = countEntries[idx];
      const base = idx * stride;
      const count = Number(countRes?.[base]?.[1] ?? 0);
      // deaths_per_min is the one metric where lower is better, so its
      // percentile is the share of players with a higher value
      const pct =
        entry.metric === "deaths_per_min"
          ? 1 - count / entry.card
          : count / entry.card;
      results[entry.playerIdx][entry.metric].pct = pct;
      if (bracket) {
        const buckets = getSortedBuckets(
          countRes?.[base + 1]?.[1] as Record<string, string>,
        );
        const { count: bracketCount, total: bracketTotal } =
          countBucketsAtOrBelow(entry.metric, buckets, Number(entry.raw));
        if (bracketTotal > 0) {
          results[entry.playerIdx][entry.metric].pct_bracket =
            entry.metric === "deaths_per_min"
              ? 1 - bracketCount / bracketTotal
              : bracketCount / bracketTotal;
        }
      }
    }
  }

  return results;
}

async function getPlayerDetails(match: Match | ParsedMatch) {
  const accountIds = match.players.map((p) => p.account_id ?? null).filter(Boolean);

  const { rows } = await db.query(
    `
    SELECT players.account_id, personaname, name, last_login, rating, status, computed_mmr
    FROM players
    LEFT JOIN player_names USING(account_id)
    LEFT JOIN notable_players USING(account_id)
    LEFT JOIN rank_tier USING(account_id)
    LEFT JOIN player_computed_mmr USING(account_id)
    LEFT JOIN subscriber USING(account_id)
    WHERE players.account_id = ANY($1)
  `,
    [accountIds],
  );

  const rowsByAccountId = new Map<number | undefined, AnyDict>(rows.map((row: AnyDict) => [row.account_id, row]));

  return match.players.map((p) => {
    const row = rowsByAccountId.get(p.account_id);
    return {
      ...p,
      personaname: row?.personaname,
      name: row?.name,
      last_login: row?.last_login,
      rank_tier: row?.rating,
      computed_mmr: row?.computed_mmr,
      is_subscriber: Boolean(row?.status),
    };
  });
}

async function getCosmetics(match: Match | ParsedMatch) {
  if ("cosmetics" in match && match.cosmetics) {
    const itemIds = Object.keys(match.cosmetics)
      .map(Number)
      .filter((id) => Number.isInteger(id));
    if (!itemIds.length) {
      return [];
    }
    const { rows } = await db.query(
      "SELECT * FROM cosmetics WHERE item_id = ANY($1::int[])",
      [itemIds],
    );
    return rows;
  }
  return null;
}

async function getMeta(matchId: number | undefined) {
  if (matchId) {
    return metaFetcher.getOrFetchData(matchId, null);
  }
  return null;
}

export async function buildMatch(
  matchId: number,
  options: { meta?: boolean },
): Promise<Match | ParsedMatch | null> {
  if (!matchId || !Number.isInteger(matchId) || matchId <= 0) {
    return null;
  }

  // track distribution of matches requested
  // const bucket = Math.floor(matchId / 1000000000);
  // redisCount((bucket + '_match_req') as MetricName);
  redisCount("build_match");

  // Check for cache
  const key = `match:${matchId}`;
  const reply = await redis.get(key);
  if (reply) {
    redisCount("match_cache_hit");
    return JSON.parse(reply);
  }

  // Attempt to fetch match and backfill what's needed
  let [match, odData]: [
    Match | ParsedMatch | null,
    GetMatchDataMetadata | null,
  ] = await getMatchBlob(matchId, allFetchers);
  if (!match) {
    return null;
  }
  match.od_data = odData;
  const [players, prodata, cosmetics, metadata] = await Promise.all([
    getPlayerDetails(match),
    getProMatchInfo(match),
    getCosmetics(match),
    getMeta(options.meta ? matchId : undefined),
  ]);
  const rankTiers = players
    .map((p) => p.rank_tier)
    .filter((r): r is number => Boolean(r));
  const avgRank = rankTiers.length ? averageMedal(rankTiers) : null;
  const bracket = avgRank ? Math.floor(avgRank / 10) : null;
  const playerBenchmarks = await getPlayerBenchmarks(match, bracket);
  let matchResult: Match | ParsedMatch = {
    ...match,
    ...prodata,
    metadata,
    players: players
      .map((p) => extendPlayerData(p, match))
      .map((p) => {
        if (!cosmetics) {
          return p;
        }
        const hero = heroes[String(p.hero_id) as keyof typeof heroes] || {};
        const playerCosmetics = cosmetics
          .filter(Boolean)
          .filter(
            (c) =>
              match &&
              "cosmetics" in match &&
              match.cosmetics?.[c.item_id] === p.player_slot &&
              (!c.used_by_heroes || c.used_by_heroes === hero.name),
          );
        return {
          ...p,
          cosmetics: playerCosmetics,
        };
      })
      .map((p, i) => {
        return { ...p, benchmarks: playerBenchmarks[i] };
      }),
    replay_url: match.replay_salt
      ? buildReplayUrl(match.match_id, match.cluster, match.replay_salt)
      : undefined,
  };
  computeMatchData(matchResult as ParsedPlayerMatch);
  estimatePositions(matchResult.players as ParsedPlayerMatch[]);
  annotateFirstbloodVictim(matchResult);

  // Save in cache
  if (matchResult && config.ENABLE_MATCH_CACHE) {
    await redis.setex(
      key,
      config.MATCH_CACHE_SECONDS,
      JSON.stringify(matchResult),
    );
  }
  return matchResult;
}
