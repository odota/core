// Cleans up old data from the database
import config from "../config.ts";
import clickhouse from "./store/clickhouse.ts";
import db from "./store/db.ts";
import { runInLoop } from "./store/queue.ts";
import { epochWeek } from "./util/utility.ts";

await runInLoop(
  async function cleanup() {
    const currentWeek = epochWeek();
    await db.query(
      "DELETE FROM team_scenarios WHERE epoch_week IS NULL OR epoch_week <= $1",
      [currentWeek - Number(config.MAXIMUM_AGE_SCENARIOS_ROWS)],
    );
    await db.query(
      "DELETE FROM scenarios WHERE epoch_week IS NULL OR epoch_week <= $1",
      [currentWeek - Number(config.MAXIMUM_AGE_SCENARIOS_ROWS)],
    );
    // let result = await db.query(
    //   "DELETE from public_matches where start_time < extract(epoch from now() - interval '12 month')::int",
    // );
    // console.log(result.command, result.rowCount);
    const result = await db.query(
      "DELETE from insert_queue where match_seq_num < (select max(match_seq_num) - 100000 from insert_queue) AND processed = TRUE",
    );
    console.log(result.command, result.rowCount);
    const logTables = await clickhouse.query<{
      name: string;
      create_table_query: string;
    }>(
      "SELECT name, create_table_query FROM system.tables WHERE database = 'system' AND name IN ('text_log', 'processors_profile_log', 'query_log')",
      undefined,
      "system",
    );
    for (const { name, create_table_query } of logTables) {
      if (!create_table_query.includes("TTL event_time + toIntervalDay(1)")) {
        await clickhouse.exec(
          `ALTER TABLE system.${name} MODIFY TTL event_time + INTERVAL 1 DAY`,
          "system",
        );
      }
    }
  },
  1 * 60 * 60 * 1000,
);
