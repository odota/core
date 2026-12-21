import { items as itemsConstants } from "dotaconstants";
import config from "../../config.ts";
import { teamScenariosQueryParams, metadata } from "./scenariosUtil.ts";
import db from "../store/db.ts";
import redis from "../store/redis.ts";
import {
  benchmarks,
  getBenchmarkBucketKeys,
  getBucketPercentileValue,
  getSortedBuckets,
} from "./benchmarksUtil.ts";
import type { Request } from "express";
import {
  countItemPopularity,
  getAnonymousAccountId,
  averageMedal,
  parallelPromise,
  isSteamID64,
  convert64to32,
  getAvatarMedium,
  getAvatarFull,
} from "./utility.ts";
import contributors, { isContributor } from "../../CONTRIBUTORS.ts";
import type pg from "pg";
import { getStartOfBlockMinutes } from "./time.ts";

export async function getDistributions() {
  const { rows } = await db.query<{
    bin: number;
    bin_name: number;
    count: number;
    cumulative_sum: number;
  }>(
    "SELECT bin, bin_name, count, cumulative_sum FROM rank_tier_distribution ORDER BY bin",
  );
  return {
    ranks: {
      rows,
      sum: { count: rows[rows.length - 1]?.cumulative_sum ?? 0 },
    },
  };
}

export async function getHeroRankings(heroId: string) {
  const result = await db.query(
    `
  SELECT players.account_id, score, personaname, name, avatar, last_login, rating as rank_tier
  from hero_ranking_v2
  join players using(account_id)
  left join player_names using(account_id)
  left join notable_players using(account_id)
  left join rank_tier using(account_id)
  WHERE hero_id = $1
  ORDER BY score DESC
  LIMIT 100
  `,
    [heroId || 0],
  );
  return {
    hero_id: Number(heroId),
    rankings: result.rows,
  };
}
export async function getHeroItemPopularity(heroId: string) {
  const purchaseLogs = await db.query<{
    purchase_log: { key: keyof typeof itemsConstants; time: string }[];
  }>(
    `
  SELECT purchase_log
  FROM player_matches
  JOIN matches USING(match_id)
  WHERE hero_id = $1 AND version IS NOT NULL
  ORDER BY match_id DESC
  LIMIT 100
  `,
    [heroId || 0],
  );
  const items = purchaseLogs.rows
    .flatMap((purchaseLog) => purchaseLog.purchase_log)
    .filter(
      (item) =>
        item && item.key && item.time != null && itemsConstants[item.key],
    )
    .map((item) => {
      const time = parseInt(item.time, 10);
      const { cost, id } = itemsConstants[item.key];
      return { cost, id, time };
    });
  const startGameItems = countItemPopularity(
    items.filter(
      (item) => item.time <= 0 && item.cost != null && item.cost <= 600,
    ),
  );
  const earlyGameItems = countItemPopularity(
    items.filter(
      (item) =>
        item.time > 0 &&
        item.time < 60 * 10 &&
        item.cost != null &&
        item.cost >= 500,
    ),
  );
  const midGameItems = countItemPopularity(
    items.filter(
      (item) =>
        item.time >= 60 * 10 &&
        item.time < 60 * 25 &&
        item.cost != null &&
        item.cost >= 1000,
    ),
  );
  const lateGameItems = countItemPopularity(
    items.filter(
      (item) => item.time >= 60 * 25 && item.cost != null && item.cost >= 2000,
    ),
  );
  return {
    start_game_items: startGameItems,
    early_game_items: earlyGameItems,
    mid_game_items: midGameItems,
    late_game_items: lateGameItems,
  };
}
export async function getHeroBenchmarks(
  heroId: string,
  bracket?: number | null,
  role?: string | null,
) {
  const ret: AnyDict = {};
  const arr = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99];
  if (bracket || role) {
    // Filtered benchmarks are weekly bucket counts, see benchmarksUtil
    const metrics = Object.keys(benchmarks);
    const keys = metrics.map((metric) =>
      getBenchmarkBucketKeys(metric, heroId, bracket ?? null, role ?? null),
    );
    const existsPipe = redis.pipeline();
    keys.forEach(([prevKey]) => existsPipe.exists(prevKey));
    const exists = (await existsPipe.exec()) ?? [];
    const hashPipe = redis.pipeline();
    keys.forEach(([prevKey, currKey], i) =>
      hashPipe.hgetall(exists[i]?.[1] ? prevKey : currKey),
    );
    const hashes = (await hashPipe.exec()) ?? [];
    metrics.forEach((metric, i) => {
      const buckets = getSortedBuckets(
        hashes[i]?.[1] as Record<string, string>,
      );
      ret[metric] = arr.map((percentile) => ({
        percentile,
        value: getBucketPercentileValue(metric, buckets, percentile),
      }));
    });
    return {
      hero_id: Number(heroId),
      result: ret,
    };
  }
  const items: [metric: string, percentile: number][] = [];
  Object.keys(benchmarks).forEach((metric) => {
    arr.forEach((percentile) => {
      items.push([metric, percentile]);
    });
  });
  await Promise.all(
    items.map(async ([metric, percentile]) => {
      // Use data from previous epoch
      let key = [
        "benchmarks",
        getStartOfBlockMinutes(Number(config.BENCHMARK_RETENTION_MINUTES), -1),
        metric,
        heroId,
        "",
      ].join(":");
      const backupKey = [
        "benchmarks",
        getStartOfBlockMinutes(Number(config.BENCHMARK_RETENTION_MINUTES), 0),
        metric,
        heroId,
        "",
      ].join(":");
      const exists = await redis.exists(key);
      if (exists === 0) {
        // No data, use backup key (current epoch)
        key = backupKey;
      }
      const card = await redis.zcard(key);
      const position = Math.floor((card || 0) * percentile);
      const result = await redis.zrange(key, position, position, "WITHSCORES");
      const obj = {
        percentile,
        value: Number(result?.[1]),
      };
      if (!ret[metric]) {
        ret[metric] = [];
      }
      ret[metric].push(obj);
    }),
  );
  return {
    hero_id: Number(heroId),
    result: ret,
  };
}

export async function getPlayerRatings(accountId: string) {
  const { rows } = await db.query(
    "SELECT time, rank_tier FROM rank_tier_history WHERE account_id = $1 ORDER BY time asc",
    [accountId],
  );
  return rows;
}
export async function getPlayerHeroRankings(accountId: string): Promise<any[]> {
  const result = await db.query(
    `
  SELECT
    hr.hero_id,
    hr.score,
    COALESCE(d.cumulative_sum::float / NULLIF(d.total, 0), 0) AS percent_rank
  FROM hero_ranking_v2 hr
  LEFT JOIN LATERAL (
    SELECT cumulative_sum, total
    FROM hero_ranking_distribution
    WHERE hero_id = hr.hero_id
      AND bin <= (floor(hr.score / 10) * 10)::int
    ORDER BY bin DESC
    LIMIT 1
  ) d ON TRUE
  WHERE hr.account_id = $1
  ORDER BY percent_rank DESC
  `,
    [accountId],
  );
  return result.rows;
}
export async function getPlayer(accountId: number): Promise<User | undefined> {
  const { rows } = await db.query<User>(
    `
    SELECT
      players.account_id,
      personaname,
      name,
      plus,
      cheese,
      steamid,
      avatar,
      profileurl,
      last_login,
      loccountrycode,
      subscriber.status,
      fh_unavailable
    FROM players
    LEFT JOIN player_names ON players.account_id = player_names.account_id
    LEFT JOIN notable_players ON players.account_id = notable_players.account_id
    LEFT JOIN subscriber ON players.account_id = subscriber.account_id
    WHERE players.account_id = $1
    LIMIT 1
    `,
    [Number(accountId)],
  );
  const playerData = rows[0];
  if (playerData) {
    playerData.avatarmedium = getAvatarMedium(playerData.avatar);
    playerData.avatarfull = getAvatarFull(playerData.avatar);
    playerData.is_contributor = isContributor(accountId.toString());
    playerData.is_subscriber = Boolean(playerData?.status);
  }
  return playerData;
}
export async function getPeers(
  input: PeersCount,
  player: { account_id: number },
) {
  let teammatesArr: PeersCount[string][] = [];
  const teammates = input;
  Object.keys(teammates).forEach((id) => {
    const tm = teammates[id];
    const numId = Number(id);
    // don't include if anonymous, self or if few games together
    if (
      numId &&
      numId !== player.account_id &&
      numId !== getAnonymousAccountId() &&
      tm.games >= 5
    ) {
      teammatesArr.push(tm);
    }
  });
  teammatesArr.sort((a, b) => b.games - a.games);
  // limit to 200 max players
  teammatesArr = teammatesArr.slice(0, 200);
  const accountIds = teammatesArr.map((t) => t.account_id);

  const { rows } = await db.query<AnyDict>(
    `
    SELECT
      players.account_id,
      personaname,
      name,
      avatar,
      last_login,
      subscriber.status
    FROM players
    LEFT JOIN player_names ON players.account_id = player_names.account_id
    LEFT JOIN notable_players ON players.account_id = notable_players.account_id
    LEFT JOIN subscriber ON players.account_id = subscriber.account_id
    WHERE players.account_id = ANY($1)
    `,
    [accountIds],
  );

  const rowsByAccountId = new Map(rows.map((row) => [row.account_id, row]));

  return teammatesArr.map((t) => {
    const row = rowsByAccountId.get(t.account_id);
    if (!row) {
      return { ...t };
    }
    return {
      ...t,
      personaname: row.personaname,
      name: row.name,
      is_contributor: isContributor(t.account_id),
      is_subscriber: Boolean(row.status),
      last_login: row.last_login,
      avatar: row.avatar,
      avatarfull: getAvatarFull(row.avatar),
    };
  });
}
export async function getProPeers(
  input: PeersCount,
  player: { account_id: number },
) {
  const teammates = input;
  const { rows }: { rows: any[] } = await db.query(
    `select *, notable_players.account_id
          FROM notable_players
          LEFT JOIN players
          ON notable_players.account_id = players.account_id
          LEFT JOIN player_names
          ON notable_players.account_id = player_names.account_id
          `,
  );
  const arr: PeersCount[string][] = rows
    .map((r) => ({
      ...r,
      avatarmedium: getAvatarMedium(r.avatar),
      avatarfull: getAvatarFull(r.avatar),
      ...teammates[r.account_id],
    }))
    .filter((r) => Number(r.account_id) !== player.account_id && r.games)
    .sort((a, b) => b.games - a.games);
  return arr;
}

export async function getMatchRankTier(
  db: pg.Pool | pg.PoolClient,
  players: { account_id?: number | null; player_slot: number }[],
) {
  const result = await Promise.all(
    players.map(async (player) => {
      if (!player.account_id) {
        return;
      }
      const { rows } = await db.query(
        "SELECT * FROM rank_tier WHERE account_id = $1",
        [player.account_id],
      );
      const row = rows[0];
      return row ? row.rating : undefined;
    }),
  );
  // Remove undefined/null values
  const filt = result.filter(Boolean);
  const avg = averageMedal(filt.map((r) => Number(r)));
  return {
    avg,
    num: filt.length,
    players: result.map((r, i) => ({
      player_slot: players[i].player_slot,
      rank_tier: r,
    })),
  };
}

export async function getItemTimings(req: Request): Promise<any[]> {
  const heroId = req.query.hero_id || 0;
  const item = req.query.item || "";
  const result = await db.query(
    `SELECT hero_id, item, time, sum(games) games, sum(wins) wins
     FROM scenarios
     WHERE item IS NOT NULL
     AND (0 = $1 OR hero_id = $1)
     AND ('' = $2 OR item = $2)
     GROUP BY hero_id, item, time ORDER BY time, hero_id, item
     LIMIT 1600`,
    [heroId, item],
  );
  return result.rows;
}
export async function getLaneRoles(req: Request): Promise<any[]> {
  const heroId = req.query.hero_id || 0;
  const lane = req.query.lane_role || 0;
  const result = await db.query(
    `SELECT hero_id, lane_role, time, sum(games) games, sum(wins) wins
     FROM scenarios
     WHERE lane_role IS NOT NULL
     AND (0 = $1 OR hero_id = $1)
     AND (0 = $2 OR lane_role = $2)
     GROUP BY hero_id, lane_role, time ORDER BY hero_id, time, lane_role
     LIMIT 1200`,
    [heroId, lane],
  );
  return result.rows;
}
export async function getTeamScenarios(req: Request): Promise<any[]> {
  const scenario =
    (teamScenariosQueryParams.includes(String(req.query.scenario)) &&
      req.query.scenario) ||
    "";
  const result = await db.query(
    `SELECT scenario, is_radiant, region, sum(games) games, sum(wins) wins
     FROM team_scenarios
     WHERE ('' = $1 OR scenario = $1)
     GROUP BY scenario, is_radiant, region ORDER BY scenario
     LIMIT 1000`,
    [scenario],
  );
  return result.rows;
}

const admins = config.ADMIN_ACCOUNT_IDS.split(",").map((e) => Number(e));

export async function getMetadata(req: Request) {
  const obj = {
    scenarios: async () => metadata,
    user: async () => req.user,
    isSubscriber: async () => {
      if (req.user?.account_id) {
        return isSubscriber(req.user.account_id);
      }
      return false;
    },
    freeCallLimit: async () => Number(config.API_FREE_LIMIT),
    freeRateLimit: async () => Number(config.NO_API_KEY_PER_MIN_LIMIT),
    premRateLimit: async () => Number(config.API_KEY_PER_MIN_LIMIT),
    beta: async () => {
      if (req.user?.account_id) {
        return admins.includes(Number(req.user?.account_id));
      }
      return false;
    },
  };
  // A bit convoluted to support proper typing and parallel, but testing this out
  return parallelPromise<{
    [P in keyof typeof obj]: Awaited<ReturnType<(typeof obj)[P]>>;
  }>(obj);
}

export async function isSubscriber(account_id: string) {
  const result: { rows: any[] } = await db.query(
    "SELECT account_id from subscriber WHERE account_id = $1 AND status = 'active'",
    [Number(account_id)],
  );
  return Boolean(result.rows?.[0]);
}

export async function isRecentVisitor(accountId: number): Promise<boolean> {
  const visitTime = Number(
    await redis.zscore("visitors", accountId.toString()),
  );
  return Boolean(visitTime);
}

export async function search(query: string) {
  let accountIdMatch: any[] = [];
  const trim = query.trim();
  if (Number.isInteger(Number(trim)) && /^\d+$/.test(trim)) {
    let query32 = isSteamID64(trim) ? convert64to32(trim) : trim;
    const { rows } = await db.query(
      `SELECT players.account_id, player_names.personaname, players.avatar
       FROM players
       LEFT JOIN player_names USING(account_id)
       WHERE players.account_id = $1`,
      [Number(query32)],
    );
    accountIdMatch = rows.map((r) => ({
      account_id: r.account_id,
      personaname: r.personaname,
      avatar: r.avatar,
      avatarfull: getAvatarFull(r.avatar),
    }));
    if (accountIdMatch.length > 0) {
      return accountIdMatch;
    }
  }
  let rows: any[] = [];
  // Require at least 3 contiguous alphanumeric chars so pg_trgm can use the index
  if (/[\p{L}\p{N}]{3}/u.test(trim)) {
    // Escape LIKE wildcards before replacing whitespace with %
    const escaped = trim.replace(/[\\%_]/g, "\\$&").replace(/\s+/g, "%");
    const personaNameMatch = await db.query(
      `
      SELECT sub.account_id, players.avatar, sub.personaname, players.last_match_time, similarity($1, sub.personaname) AS sml
      FROM (
        SELECT account_id, personaname
        FROM player_names
        WHERE personaname ILIKE $2
        ORDER BY personaname <-> $1
        LIMIT 200
      ) sub
      LEFT JOIN players USING(account_id)
      ORDER BY sml DESC, players.last_match_time DESC NULLS LAST
      LIMIT 50;
      `,
      [trim, `%${escaped}%`],
    );
    rows = personaNameMatch.rows.map((r) => ({
      account_id: r.account_id,
      avatarfull: getAvatarFull(r.avatar),
      personaname: r.personaname,
      last_match_time: r.last_match_time,
      sml: r.sml,
    }));
  }
  return [...accountIdMatch, ...rows];
}

let trackedPlayers: Set<number> = new Set();
let trackedPlayersUpdatedAt = 0;
let trackedPlayersPromise: Promise<Set<number>> | null = null;

export async function getTrackedPlayers(): Promise<Set<number>> {
  const now = Date.now();
  if (trackedPlayersUpdatedAt && now - trackedPlayersUpdatedAt <= 60 * 1000) {
    return trackedPlayers;
  }
  if (!trackedPlayersPromise) {
    trackedPlayersPromise = (async () => {
      try {
        const { rows: subs } = await db.query<{ account_id: string }>(
          "SELECT account_id FROM subscriber WHERE status = 'active'",
        );
        const subIds = subs.map((sub) => Number(sub.account_id));
        const contribs = Object.keys(contributors).map(Number);
        console.log(
          "[TRACKED] %s subscribers, %s contributors",
          subIds.length,
          contribs.length,
        );
        trackedPlayers = new Set([...subIds, ...contribs]);
        trackedPlayersUpdatedAt = Date.now();
        return trackedPlayers;
      } finally {
        trackedPlayersPromise = null;
      }
    })();
  }
  return trackedPlayersPromise;
}
