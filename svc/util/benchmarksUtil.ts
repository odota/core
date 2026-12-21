import redis from "../store/redis.ts";
import { getStartOfBlockMinutes } from "./time.ts";

export const benchmarks: Record<
  string,
  (m: ApiData | Match, p: ApiDataPlayer | Player) => number
> = {
  gold_per_min(m, p) {
    return p.gold_per_min;
  },
  xp_per_min(m, p) {
    return p.xp_per_min;
  },
  kills_per_min(m, p) {
    return (p.kills / m.duration) * 60;
  },
  deaths_per_min(m, p) {
    return (p.deaths / m.duration) * 60;
  },
  assists_per_min(m, p) {
    return (p.assists / m.duration) * 60;
  },
  last_hits_per_min(m, p) {
    return (p.last_hits / m.duration) * 60;
  },
  denies_per_min(m, p) {
    return (p.denies / m.duration) * 60;
  },
  hero_damage_per_min(m, p) {
    return (p.hero_damage / m.duration) * 60;
  },
  hero_healing_per_min(m, p) {
    return (p.hero_healing / m.duration) * 60;
  },
  tower_damage(m, p) {
    return p.tower_damage;
  },
  // stuns_per_min(m, p) {
  //   return (p.stuns / m.duration) * 60;
  // },
  // lhten(m, p) {
  //   return p.lh_t && p.lh_t[10];
  // },
};

// The bracket and role benchmarks are counted per bucket of values instead of
// keeping every match like the unfiltered sets do. One hash per day holds
// bucket -> matches, so they can cover several days, which they need since a
// hero in one bracket and role only gets a few matches an hour. Sizes keep
// the usual range of each metric to about 100 buckets.
export const benchmarkBucketSizes: Record<string, number> = {
  gold_per_min: 10,
  xp_per_min: 20,
  kills_per_min: 0.01,
  deaths_per_min: 0.01,
  assists_per_min: 0.01,
  last_hits_per_min: 0.2,
  denies_per_min: 0.01,
  hero_damage_per_min: 20,
  hero_healing_per_min: 5,
  tower_damage: 250,
};
export const BENCHMARK_BUCKET_DAYS = 7;

export function getBenchmarkBucket(metric: string, value: number) {
  // The epsilon keeps 0.29 / 0.01 from landing in bucket 28
  return Math.floor(value / benchmarkBucketSizes[metric] + 1e-9);
}

function getBucketValue(metric: string, bucket: number) {
  return Math.round(bucket * benchmarkBucketSizes[metric] * 1e6) / 1e6;
}

// Key slots are benchmark_buckets:<day>:<metric>:<hero>:<bracket>:<role>,
// empty for a filter not in use
export function getBenchmarkBucketKey(
  day: string,
  metric: string,
  heroId: number | string,
  bracket: number | null,
  role: string | null,
) {
  return [
    "benchmark_buckets",
    day,
    metric,
    heroId,
    bracket ?? "",
    role ?? "",
  ].join(":");
}

// Keys for each day in the window, today included
export function getBenchmarkBucketKeys(
  metric: string,
  heroId: number | string,
  bracket: number | null,
  role: string | null,
) {
  const keys: string[] = [];
  for (let i = BENCHMARK_BUCKET_DAYS - 1; i >= 0; i -= 1) {
    keys.push(
      getBenchmarkBucketKey(
        getStartOfBlockMinutes(60 * 24, -i),
        metric,
        heroId,
        bracket,
        role,
      ),
    );
  }
  return keys;
}

export function addToBenchmarkBuckets(
  metric: string,
  value: number,
  heroId: number,
  bracket: number | null,
  role: string | null,
) {
  const key = getBenchmarkBucketKey(
    getStartOfBlockMinutes(60 * 24),
    metric,
    heroId,
    bracket,
    role,
  );
  redis.hincrby(key, String(getBenchmarkBucket(metric, value)), 1);
  redis.expireat(
    key,
    getStartOfBlockMinutes(60 * 24, BENCHMARK_BUCKET_DAYS + 1),
  );
}

// Sums the daily hashes into [bucket, matches] pairs sorted by bucket
export function mergeBenchmarkBuckets(
  hashes: (Record<string, string> | null | undefined)[],
) {
  const merged = new Map<number, number>();
  for (const hash of hashes) {
    for (const [bucket, count] of Object.entries(hash ?? {})) {
      merged.set(
        Number(bucket),
        (merged.get(Number(bucket)) ?? 0) + Number(count),
      );
    }
  }
  return [...merged.entries()].sort((a, b) => a[0] - b[0]);
}

// Same position the sorted sets use (floor(total * percentile), from the
// lowest), reported as the bottom of the bucket it falls in
export function getBucketPercentileValue(
  metric: string,
  buckets: [bucket: number, count: number][],
  percentile: number,
) {
  const total = buckets.reduce((sum, [, count]) => sum + count, 0);
  const position = Math.floor(total * percentile);
  let seen = 0;
  for (const [bucket, count] of buckets) {
    seen += count;
    if (seen > position) {
      return getBucketValue(metric, bucket);
    }
  }
  return NaN;
}

// Matches at or below the value's bucket, and the total, for the percentile
// of one player
export function countBucketsAtOrBelow(
  metric: string,
  buckets: [bucket: number, count: number][],
  value: number,
) {
  const own = getBenchmarkBucket(metric, value);
  let count = 0;
  let total = 0;
  for (const [bucket, n] of buckets) {
    total += n;
    if (bucket <= own) {
      count += n;
    }
  }
  return { count, total };
}
