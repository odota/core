import { apiFetcher, gcFetcher } from "./fetcher/allFetchers.ts";
import db, { withTransaction } from "./store/db.ts";
import { redisCount } from "./store/redis.ts";
import { average, isRadiant, isRanked, isTurbo } from "./util/utility.ts";
import { addReliableJob, runInLoop } from "./store/queue.ts";
import { PRIORITY } from "./util/priority.ts";
import {
  GLICKO_DEFAULT_RATING,
  GLICKO_DEFAULT_RD,
  decayRd,
  glickoExpected,
  glickoUpdate,
  rms,
} from "./util/glicko.ts";

const EXISTING_ROW_DEFAULT_RD = 150;

type RatingQueuePlayer = {
  player_slot: number;
  hero_id: number;
};

await runInLoop(async function rate() {
  const { rows } = await db.query<{
    match_seq_num: number;
    match_id: number;
    radiant_win: boolean;
    game_mode: number;
    lobby_type: number | null;
    players: RatingQueuePlayer[] | null;
  }>(
    "SELECT match_seq_num, match_id, radiant_win, game_mode, lobby_type, players from rating_queue order by match_seq_num ASC LIMIT 1",
  );
  const row = rows[0];
  if (!row) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return;
  }
  let gcMatch = await gcFetcher.getData(row.match_id);
  if (!gcMatch) {
    // Try re-queueing the job. If it's a duplicate, it'll be dropped
    await addReliableJob(
      {
        name: "gcdata",
        data: {
          match_id: row.match_id,
          reconcile: false,
        },
      },
      { priority: PRIORITY.AUTO_GCDATA },
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return;
  }
  // Get ratings of all players in the match, otherwise default value
  const accountIds = gcMatch.players.map((p) => p.account_id);
  if (!accountIds.every(Boolean)) {
    // undefined account ID, delete the row
    await db.query("DELETE FROM rating_queue WHERE match_seq_num = $1", [
      row.match_seq_num,
    ]);
    redisCount("rater_skip");
    return;
  }
  const now = new Date();
  const turbo = isTurbo(row);
  const updatePlayerRating =
    turbo ||
    row.lobby_type == null ||
    isRanked({ lobby_type: row.lobby_type });
  const tableName = turbo ? "player_computed_mmr_turbo" : "player_computed_mmr";
  const { rows: existingRatings } = await db.query<{
    account_id: number;
    computed_mmr: number;
    rd: number | null;
    last_rated_at: Date | null;
  }>(
    `SELECT account_id, computed_mmr, rd, last_rated_at FROM ${tableName} WHERE account_id = ANY($1::bigint[])`,
    [accountIds],
  );
  const ratingMap = new Map<number, { rating: number; rd: number }>();
  for (const r of existingRatings) {
    ratingMap.set(r.account_id, {
      rating: r.computed_mmr ?? GLICKO_DEFAULT_RATING,
      rd: decayRd(r.rd ?? EXISTING_ROW_DEFAULT_RD, r.last_rated_at, now),
    });
  }
  const getPlayerState = (accountId: number) =>
    ratingMap.get(accountId) ?? {
      rating: GLICKO_DEFAULT_RATING,
      rd: GLICKO_DEFAULT_RD,
    };

  const radiantPlayers = gcMatch.players.filter((p) => isRadiant(p));
  const direPlayers = gcMatch.players.filter((p) => !isRadiant(p));

  // Compute team average ratings and composite RDs
  const currRating1 = average(
    radiantPlayers.map((p) => getPlayerState(p.account_id!).rating),
  );
  const currRating2 = average(
    direPlayers.map((p) => getPlayerState(p.account_id!).rating),
  );
  const teamRd1 = rms(
    radiantPlayers.map((p) => getPlayerState(p.account_id!).rd),
  );
  const teamRd2 = rms(
    direPlayers.map((p) => getPlayerState(p.account_id!).rd),
  );

  // Team expected outcomes under Glicko-1
  const e1 = glickoExpected(currRating1, currRating2, teamRd2);
  const e2 = glickoExpected(currRating2, currRating1, teamRd1);
  const win1 = Number(row.radiant_win);
  const win2 = Number(!row.radiant_win);

  const heroIdBySlot = new Map<number, number>();
  if (!turbo) {
    const heroPlayers =
      row.players ?? (await apiFetcher.getData(row.match_id))?.players ?? [];
    for (const p of heroPlayers) {
      if (p.hero_id) {
        heroIdBySlot.set(p.player_slot, p.hero_id);
      }
    }
  }

  await withTransaction(async (trx) => {
    // Batch-fetch existing hero rankings for non-turbo matches
    const heroMap = new Map<
      string,
      { rating: number; rd: number; lastPlayed: Date | null }
    >();
    if (heroIdBySlot.size > 0) {
      const heroIds = Array.from(new Set(heroIdBySlot.values()));
      const { rows: existingHeroRows } = await trx.query<{
        account_id: number;
        hero_id: number;
        score: number;
        rd: number;
        last_played: Date;
      }>(
        `SELECT account_id, hero_id, score, rd, last_played
         FROM hero_ranking_v2
         WHERE account_id = ANY($1::bigint[]) AND hero_id = ANY($2::int[])`,
        [accountIds, heroIds],
      );
      for (const hr of existingHeroRows) {
        // Reconstruct rating from conservative score (score = rating - 2 * rd) before RD decay
        heroMap.set(`${hr.account_id}:${hr.hero_id}`, {
          rating: hr.score + 2 * hr.rd,
          rd: hr.rd,
          lastPlayed: hr.last_played,
        });
      }
    }

    console.log("match %s, radiant_win: %s", row.match_id, row.radiant_win);
    for (let p of gcMatch.players) {
      const accountId = p.account_id!;
      const rad = isRadiant(p);
      const score = rad ? win1 : win2;
      const oppRating = rad ? currRating2 : currRating1;
      const oppRd = rad ? teamRd2 : teamRd1;
      if (updatePlayerRating) {
        const { rating: oldRating, rd: oldRd } = getPlayerState(accountId);
        const { rating: newRating, rd: newRd, delta } = glickoUpdate({
          rating: oldRating,
          rd: oldRd,
          expected: rad ? e1 : e2,
          oppRd,
          score,
        });
        console.log(
          "account_id: %s, oldRating: %s, newRating: %s, delta: %s, rd: %s -> %s",
          accountId,
          oldRating,
          newRating,
          delta,
          oldRd,
          newRd,
        );
        await trx.query(
          `INSERT INTO ${tableName}(account_id, computed_mmr, delta, match_id, rd, last_rated_at)
           VALUES($1, $2, $3, $4, $5, $6)
           ON CONFLICT(account_id) DO UPDATE SET
             computed_mmr = EXCLUDED.computed_mmr,
             delta = EXCLUDED.delta,
             match_id = EXCLUDED.match_id,
             rd = EXCLUDED.rd,
             last_rated_at = EXCLUDED.last_rated_at`,
          [accountId, newRating, delta, row.match_id, newRd, now],
        );
      }

      // Update hero ranking for non-turbo matches (ranked and unranked)
      const heroId = heroIdBySlot.get(p.player_slot);
      if (heroId) {
        const existing = heroMap.get(`${accountId}:${heroId}`);
        const oldHeroRating = existing?.rating ?? GLICKO_DEFAULT_RATING;
        const oldHeroRd = decayRd(
          existing?.rd ?? GLICKO_DEFAULT_RD,
          existing?.lastPlayed,
          now,
        );
        const heroExpected = glickoExpected(oldHeroRating, oppRating, oppRd);
        const { rating: newHeroRating, rd: newHeroRd } = glickoUpdate({
          rating: oldHeroRating,
          rd: oldHeroRd,
          expected: heroExpected,
          oppRd,
          score,
        });
        // Conservative score (rating - 2 * rd) penalizes low sample size and inactivity
        const conservativeScore = newHeroRating - 2 * newHeroRd;
        await trx.query(
          `INSERT INTO hero_ranking_v2(account_id, hero_id, score, rd, last_played)
           VALUES($1, $2, $3, $4, $5)
           ON CONFLICT(account_id, hero_id) DO UPDATE SET
             score = EXCLUDED.score,
             rd = EXCLUDED.rd,
             last_played = EXCLUDED.last_played`,
          [accountId, heroId, conservativeScore, newHeroRd, now],
        );
      }
    }

    // Delete row
    await trx.query("DELETE FROM rating_queue WHERE match_seq_num = $1", [
      row.match_seq_num,
    ]);
  });
  redisCount("rater");
}, 0);
