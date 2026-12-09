// Runs health checks periodically and writes result to Redis
import { statfs } from "node:fs/promises";
import config from "../config.ts";
import { apps } from "../ecosystem.config.js";
import clickhouse from "./store/clickhouse.ts";
import db from "./store/db.ts";
import redis from "./store/redis.ts";
import { runInLoop } from "./store/queue.ts";
import { getSteamAPIData, SteamAPIUrls } from "./util/http.ts";

const health: Record<string, () => Promise<Metric>> = {
  postgresUsage: async () => {
    const result = await db.query("select pg_database_size('yasp')");
    return {
      metric: result.rows[0]?.pg_database_size,
      limit: 3.5 * 10 ** 11,
    };
  },
  redisUsage: async () => {
    const info = await redis.info();
    const line = info
      .split("\n")
      .find((line: string) => line.startsWith("used_memory"));
    return {
      metric: Number(line?.split(":")[1]),
      limit: 10 * 10 ** 9,
    };
  },
  clickhouseUsage: async () => {
    const rows = await clickhouse.query<{ size: number }>(
      `
SELECT sum(bytes_on_disk) as size
FROM system.parts
WHERE database = 'yasp' AND active;
`,
    );
    return {
      metric: Number(rows[0]?.size || 0),
      limit: 3400000000000 * 0.9,
    };
  },
  diskUsage: async () => {
    const result = await statfs("/");
    return {
      metric: (result.blocks - result.bavail) * result.bsize,
      limit: result.blocks * result.bsize,
    };
  },
  seqNumDelay: async () => {
    const url = SteamAPIUrls.api_history({});
    const body = await getSteamAPIData<MatchHistory>({ url, proxy: true });
    const currSeqNum = body.result.matches[0]?.match_seq_num;
    const { rows } = await db.query(
      "select max(match_seq_num) from insert_queue;",
    );
    const numResult = Number(rows[0]?.max) || 0;
    const metric = !currSeqNum || !numResult ? 0 : currSeqNum - numResult;
    return {
      metric,
      limit: 50000,
    };
  },
  gcDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'gcdata'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  parseDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'parse'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  fhDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'fhQueue'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  mmrDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'mmrQueue'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  scenariosDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'scenariosQueue'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  profileDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'profileQueue'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  rateDelay: async () => {
    const result = await db.query("select count(*) from rating_queue");
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  insertDelay: async () => {
    const result = await db.query(
      "select count(*) from insert_queue WHERE processed = FALSE",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
  countsDelay: async () => {
    const result = await db.query(
      "select count(*) from queue where type = 'counts'",
    );
    return {
      metric: result.rows[0]?.count,
      limit: 50000,
    };
  },
};

// Get list of backend processes
apps.forEach((app) => {
  // Add a check for each's health status
  if (app.monitor) {
    health[app.name] = async () => {
      // processes refresh keys as they run
      // Store the duration of the run
      // Set expire to HEALTH_TIMEOUT, so can use TTL to find the timestamp
      const run = await redis.get("lastRun:" + app.name);
      const limit = Number(config.HEALTH_TIMEOUT);
      const metric = run ? Math.floor(Number(run) / 1000) : limit;
      return {
        metric,
        limit,
      };
    };
  }
});

await runInLoop(async function monitor() {
  const result: Record<string, Metric> = {};
  for (let [key, value] of Object.entries(health)) {
    let final: Metric = {
      metric: 1,
      limit: 1,
      timestamp: Math.floor(Date.now() / 1000),
    };
    try {
      final = await value();
      final.timestamp = Math.floor(Date.now() / 1000);
      console.log("[%s]: %s", key, JSON.stringify(final));
    } catch (e) {
      console.log("[%s] error: %s", key, e);
    }
    result[key] = final;
  }
  await redis.set("health:v2", JSON.stringify(result));
  await redis.expire("health:v2", 900);
}, 10000);
