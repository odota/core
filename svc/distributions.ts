// Refreshes distribution materialized views periodically
import db from "./store/db.ts";
import { runInLoop } from "./store/queue.ts";

await runInLoop(
  async function distributions() {
    await db.query(
      "REFRESH MATERIALIZED VIEW CONCURRENTLY rank_tier_distribution",
    );
    await db.query(
      "REFRESH MATERIALIZED VIEW CONCURRENTLY hero_ranking_distribution",
    );
  },
  1 * 60 * 60 * 1000,
);
