import type { Express } from "express";
import assert from "node:assert";
import supertest from "supertest";
import stripe from "../svc/store/stripe.ts";
import redis from "../svc/store/redis.ts";
import summariesApi from "../json/summaries_api.json" with { type: "json" };
import historyApi from "../json/history_api.json" with { type: "json" };
import retrieverPlayer from "../json/retriever_player.json" with { type: "json" };
import detailsApiPro from "../json/details_api_pro.json" with { type: "json" };
import retrieverMatch from "../json/retriever_match.json" with { type: "json" };
import detailsApi from "../json/details_api.json" with { type: "json" };
import { Client as DBClient } from "pg";
import { readFileSync } from "node:fs";
import nock from "nock";
import config from "../config.ts";
import spec from "../svc/api/spec.ts";
import { getPlayerMatches } from "../svc/util/buildPlayer.ts";
import { insertMatch } from "../svc/util/insert.ts";
import { buildMatch, getPlayerBenchmarks } from "../svc/util/buildMatch.ts";
import {
  addToBenchmarkBuckets,
  BENCHMARK_BUCKET_MINUTES,
  getBenchmarkBucket,
  getBenchmarkBucketKey,
} from "../svc/util/benchmarksUtil.ts";
import { getStartOfBlockMinutes } from "../svc/util/time.ts";
import db, { upsertPlayer } from "../svc/store/db.ts";
import clickhouse from "../svc/store/clickhouse.ts";
import { suite, test, before, beforeEach, after } from "node:test";
import { S3Client } from "@bradenmacdonald/s3-lite-client";
import {
  averageMedal,
  isEvent,
  styleText,
  wilsonScore,
} from "../svc/util/utility.ts";
import { addReliableJob } from "../svc/store/queue.ts";
import { computeMatchData } from "../svc/util/compute.ts";
import { buildPublicMatchesQuery } from "../svc/api/requests/publicMatchParams.ts";

const { RETRIEVER_HOST, POSTGRES_URL } = config;
const initPostgresHost = POSTGRES_URL.replace("/yasp_test", "/postgres");
const testKey = "56bc4c35-586c-4f58-a55b-7a5247613872";
let app: Express;

// fake api responses
nock("http://api.steampowered.com")
  // fake 500 error to test error handling
  .get("/IDOTA2Match_570/GetMatchDetails/V001/")
  .query(true)
  .reply(500, {})
  // fake match details
  .get("/IDOTA2Match_570/GetMatchDetails/V001/")
  .query(true)
  // Once on insert call and once during parse processor
  .times(2)
  .reply(200, detailsApi)
  // fake player summaries
  .get("/ISteamUser/GetPlayerSummaries/v0002/")
  .query(true)
  .reply(200, summariesApi)
  // fake full history
  .get("/IDOTA2Match_570/GetMatchHistory/V001/")
  .query(true)
  .reply(200, historyApi);

nock(`http://${RETRIEVER_HOST}`)
  .get(/\/profile\/.*/)
  // fake mmr response up to 14 times for 7 non-anonymous players in test match inserted twice
  // add 1 more for refresh request
  // add 3 more for discovered players
  .times(18)
  .query(true)
  .reply(200, retrieverPlayer)
  // fake error to test handling
  .get("/match/1781962623")
  .query(true)
  .reply(500, {})
  // fake GC match details
  .get("/match/1781962623")
  .query(true)
  // We faked the replay salt to 1 to match the testfile name
  .reply(200, retrieverMatch);
// NOTE: If updating to nock 14+ it will also capture requests made to Stripe API which we need to either bypass or mock

await initPostgres();
await initRedis();
await initClickhouse();
await initRustfs();
await loadMatches();
await loadPlayers();
await startServices();
// Wait to give mmr time to update
await new Promise((resolve) => setTimeout(resolve, 2000));

async function initRedis() {
  console.log("wiping redis");
  await redis.flushdb();
}

async function initPostgres() {
  const client = new DBClient({
    connectionString: initPostgresHost,
  });
  client.connect();
  console.log("drop postgres test database");
  await client.query("DROP DATABASE IF EXISTS yasp_test");
  console.log("create postgres test database");
  await client.query("CREATE DATABASE yasp_test");
  const client2 = new DBClient({
    connectionString: POSTGRES_URL,
  });
  client2.connect();
  console.log("create postgres test tables");
  const query = readFileSync("./sql/create_tables.sql", "utf8");
  await client2.query(query);
  console.log("insert postgres test data");
  // populate the DB with this leagueid so we insert a pro match
  await db.query(
    "INSERT INTO leagues(leagueid, tier) VALUES(5399, 'professional')",
  );
}

async function initClickhouse() {
  console.log("drop clickhouse test database");
  await clickhouse.exec("DROP DATABASE IF EXISTS yasp_test", "");
  console.log("create clickhouse test database");
  await clickhouse.exec("CREATE DATABASE yasp_test", "");
  console.log("create clickhouse tables");
  const tables = readFileSync("./sql/create_tables.ch.sql", "utf8")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (let sql of tables) {
    await clickhouse.exec(sql, "yasp_test");
  }
}

async function initRustfs() {
  const client = new S3Client({
    endPoint: config.ARCHIVE_S3_ENDPOINT,
    region: "local",
    accessKey: config.ARCHIVE_S3_KEY_ID,
    secretKey: config.ARCHIVE_S3_KEY_SECRET,
    bucket: config.BLOB_ARCHIVE_S3_BUCKET,
  });
  // Make a new test bucket with a new name
  // There's no good way to delete the test bucket automatically since we can't delete nonempty buckets
  console.log("create rustfs test bucket");
  await client.makeBucket(config.BLOB_ARCHIVE_S3_BUCKET);
  // Put a test blob
  await client.putObject("test", "test");
  // Assert we can read without exception
  const result = await client.getObject("test");
  assert.equal(await result.text(), "test");
  // Assert it rejects when reading invalid key
  assert.rejects(async () => {
    await client.getObject("invalid");
  });
}

async function startServices() {
  console.log("starting services");
  import("../svc/gcdata.ts");
  import("../svc/parser.ts");
  import("../svc/mmr.ts");
  const web = await import("../svc/web.ts");
  app = web.app;
}

async function loadMatches() {
  console.log("loading matches");
  const arr = [detailsApi.result, detailsApiPro.result, detailsApiPro.result];
  for (let m of arr) {
    await insertMatch(m, {
      type: "api",
      // Pretend to be scanner insert so we queue mmr/counts update etc.
      origin: "scanner",
      skipParse: true,
    });
  }
}

async function loadPlayers() {
  console.log("loading players");
  await Promise.all(
    summariesApi.response.players.map((p) => upsertPlayer(db, p)),
  );
}

suite(styleText("blue", "AVERAGE MEDAL"), async () => {
  test("should calculate average medal correctly", () => {
    const test1 = [14, 15, 21];
    assert.equal(averageMedal(test1), 15);
    const test2 = [80, 80, 80];
    assert.equal(averageMedal(test2), 75);
  });
  test("wilsonScore gives the matchups page advantage", () => {
    // same as the wilsonScore the web matchups page uses
    assert.equal(Math.round(wilsonScore(38, 79) * 100), 39);
    assert.equal(Math.round(wilsonScore(39, 71) * 100), 45);
    assert.equal(wilsonScore(0, 10), 0);
  });
});

suite(styleText("blue", "ACTIONS PER MINUTE"), async () => {
  test("should count the time before the horn", () => {
    const pm = {
      actions: { "1": 300, "4": 100 },
      duration: 1110,
    } as unknown as ParsedPlayerMatch;
    computeMatchData(pm, { pre_game_duration: 90 });
    assert.equal(pm.actions_per_min, 20);
  });
  test("should use only the duration when pre_game_duration is missing", () => {
    const pm = {
      actions: { "1": 300, "4": 100 },
      duration: 1110,
    } as unknown as ParsedPlayerMatch;
    computeMatchData(pm);
    assert.equal(pm.actions_per_min, 21);
  });
});

suite(styleText("blue", "BENCHMARK BUCKETS"), async () => {
  // Hero ids no test match uses
  const heroId = 999;
  const newHeroId = 998;
  const lastWeek = getStartOfBlockMinutes(BENCHMARK_BUCKET_MINUTES, -1);
  before(async () => {
    for (const role of [null, "core"]) {
      const key = getBenchmarkBucketKey(
        lastWeek,
        "gold_per_min",
        heroId,
        5,
        role,
      );
      // Last week: one 300 gpm match and 400, 405, ... 895
      await redis.hincrby(key, "30", 1);
      for (let i = 0; i < 100; i += 1) {
        await redis.hincrby(
          key,
          String(getBenchmarkBucket("gold_per_min", 400 + i * 5)),
          1,
        );
      }
      // This week isn't read while last week has data
      for (let i = 0; i < 50; i += 1) {
        addToBenchmarkBuckets("gold_per_min", 2000, heroId, 5, role);
      }
    }
    // A hero with only this week's matches
    for (let i = 0; i < 10; i += 1) {
      addToBenchmarkBuckets("gold_per_min", 300 + i * 10, newHeroId, 5, "core");
    }
  });
  test("buckets don't lose a step to float division", () => {
    assert.equal(getBenchmarkBucket("kills_per_min", 0.29), 29);
    assert.equal(getBenchmarkBucket("gold_per_min", 509), 50);
  });
  test("filtered benchmarks read last week's buckets", async () => {
    const res = await supertest(app).get(
      `/api/benchmarks?hero_id=${heroId}&bracket=5&role=core`,
    );
    assert.equal(res.statusCode, 200);
    const gpm = res.body.result.gold_per_min;
    // 101 matches: position 50 is 645 gpm, reported as its bucket, 640
    assert.equal(gpm.find((p: any) => p.percentile === 0.5).value, 640);
    assert.equal(gpm.find((p: any) => p.percentile === 0.99).value, 890);
    assert.equal(gpm.find((p: any) => p.percentile === 0.1).value, 440);
  });
  test("filtered benchmarks fall back to this week", async () => {
    const res = await supertest(app).get(
      `/api/benchmarks?hero_id=${newHeroId}&bracket=5&role=core`,
    );
    assert.equal(res.statusCode, 200);
    const gpm = res.body.result.gold_per_min;
    assert.equal(gpm.find((p: any) => p.percentile === 0.5).value, 350);
  });
  test("a filter with no matches returns null values", async () => {
    const res = await supertest(app).get(
      `/api/benchmarks?hero_id=${heroId}&role=support`,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.result.gold_per_min[0].value, null);
  });
  test("match players get a percentile within the bracket", async () => {
    const match = {
      match_id: 1,
      game_mode: 22,
      duration: 600,
      players: [{ player_slot: 0, hero_id: heroId, gold_per_min: 645 }],
    } as unknown as Match;
    const [player] = await getPlayerBenchmarks(match, 5);
    // 300 and 400 to 645 are at or below the 640 bucket: 51 of 101
    assert.equal(player.gold_per_min.pct_bracket, 51 / 101);
  });
});

suite(styleText("blue", "EVENT MATCHES"), async () => {
  test("isEvent detects event game modes and lobby types", () => {
    assert.equal(isEvent({ game_mode: 19, lobby_type: 0 }), true);
    assert.equal(isEvent({ game_mode: 1, lobby_type: 12 }), true);
    assert.equal(isEvent({ game_mode: 19, lobby_type: 12 }), true);
    assert.equal(isEvent({ game_mode: 22, lobby_type: 7 }), false);
  });
});

suite(styleText("blue", "API MANAGEMENT"), async () => {
  let previousKey: string;
  let previousCustomer: string;
  let previousSub: string;
  let previousIsCanceled: boolean;
  beforeEach(async () => {
    const { rows: res } = await db.query(
      "SELECT * FROM api_keys WHERE account_id = 1",
    );
    previousKey = res[0]?.api_key;
    previousCustomer = res[0]?.customer_id;
    previousSub = res[0]?.subscription_id;
    previousIsCanceled = res[0]?.is_canceled;
  });

  test("should get 403 when not logged in.", async () => {
    const res = await supertest(app).get("/keys");
    assert.equal(res.statusCode, 403);
  });

  test("should not get fields for GET", async () => {
    const res = await supertest(app).get("/keys?loggedin=1");
    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(res.text, "{}");
  });

  // test("should create api key", async () => {
  //   let res = await supertest(app)
  //     .post("/keys?loggedin=1")
  //     .send({
  //       token: {
  //         id: "tok_visa",
  //         email: "test@test.com",
  //       },
  //     });
  //   assert.equal(res.statusCode, 200);

  //   res = await supertest(app).get("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   assert.equal(res.body.customer.credit_brand, "Visa");
  //   assert.notEqual(res.body.customer.api_key, null);
  //   assert.equal(Array.isArray(res.body.openInvoices), true);
  //   assert.equal(Array.isArray(res.body.usage), true);
  //   const { rows } = await db.raw(
  //     "select api_key from api_keys where api_key = ? AND is_canceled IS NOT TRUE",
  //     [res.body.customer.api_key],
  //   );
  //   assert.equal(rows.length, 1);
  // });

  // test("post should not change key", async () => {
  //   let res = await supertest(app).get("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   assert.equal(res.body.customer.credit_brand, "Visa");

  //   const previousCredit = res.body.customer.credit_brand;

  //   res = await supertest(app)
  //     .post("/keys?loggedin=1")
  //     .send({
  //       token: {
  //         id: "tok_discover",
  //         email: "test@test.com",
  //       },
  //     });
  //   assert.equal(res.statusCode, 200);

  //   const res2 = await db.from("api_keys").where({
  //     account_id: 1,
  //   });
  //   if (res2.length === 0) {
  //     throw Error("No API record found");
  //   }
  //   assert.equal(res2[0].customer_id, previousCustomer);
  //   assert.equal(res2[0].subscription_id, previousSub);

  //   res = await supertest(app).get("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   assert.equal(res.body.customer.credit_brand, previousCredit);
  //   assert.equal(res.body.customer.api_key, previousKey);
  // });

  // test("put should update payment but not change customer/sub", async () => {
  //   let res = await supertest(app)
  //     .put("/keys?loggedin=1")
  //     .send({
  //       token: {
  //         id: "tok_mastercard",
  //         email: "test@test.com",
  //       },
  //     });
  //   assert.equal(res.statusCode, 200);

  //   res = await supertest(app).get("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   assert.equal(res.body.customer.credit_brand, "MasterCard");
  //   assert.equal(res.body.customer.api_key, previousKey);

  //   const res2 = await db.from("api_keys").where({
  //     account_id: 1,
  //   });
  //   if (res2.length === 0) {
  //     throw Error("No API record found");
  //   }
  //   assert.equal(res2[0].customer_id, previousCustomer);
  //   assert.equal(res2[0].subscription_id, previousSub);
  // });
  // test("delete should set is_deleted and remove from redis but not change other db fields", async () => {
  //   assert.notEqual(previousKey, null);
  //   assert.equal(previousIsCanceled, undefined);
  //   const res = await supertest(app).delete("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   const res2 = await db.from("api_keys").where({
  //     account_id: 1,
  //   });
  //   if (res2.length === 0) {
  //     throw Error("No API record found");
  //   }
  //   assert.equal(res2[0].api_key, previousKey);
  //   assert.equal(res2[0].customer_id, previousCustomer);
  //   assert.equal(res2[0].subscription_id, previousSub);
  //   assert.equal(res2[0].is_canceled, true);
  // });

  // test("should get new key with new sub but not change customer", async () => {
  //   let res = await supertest(app)
  //     .post("/keys?loggedin=1")
  //     .send({
  //       token: {
  //         id: "tok_discover",
  //         email: "test@test.com",
  //       },
  //     });
  //   assert.equal(res.statusCode, 200);

  //   const res2 = await db.from("api_keys").where({
  //     account_id: 1,
  //     is_canceled: null,
  //   });
  //   if (res2.length === 0) {
  //     throw Error("No API record found");
  //   }
  //   assert.equal(res2[0].customer_id, previousCustomer);
  //   assert.notEqual(res2[0].subscription_id, previousSub);

  //   res = await supertest(app).get("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   assert.equal(res.body.customer.credit_brand, "Discover");
  //   assert.notEqual(res.body.customer.api_key, null);
  //   assert.notEqual(res.body.customer.api_key, previousKey);
  // });
  // test("should fail to create key if open invoice", async () => {
  //   // delete the key first
  //   let res = await supertest(app).delete("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);

  //   await stripe.invoiceItems.create({
  //     customer: previousCustomer,
  //     price: "price_1Lm1siCHN72mG1oKkk3Jh1JT", // test $123 one time
  //   });

  //   const invoice = await stripe.invoices.create({
  //     customer: previousCustomer,
  //   });

  //   await stripe.invoices.finalizeInvoice(invoice.id);

  //   res = await supertest(app)
  //     .post("/keys?loggedin=1")
  //     .send({
  //       token: {
  //         id: "tok_discover",
  //         email: "test@test.com",
  //       },
  //     });
  //   assert.equal(res.statusCode, 402);
  //   assert.equal(res.body.error, "Open invoice");

  //   res = await supertest(app).get("/keys?loggedin=1");
  //   assert.equal(res.statusCode, 200);
  //   assert.equal(res.body.customer, null);
  //   assert.equal(res.body.openInvoices[0].id, invoice.id);
  //   assert.equal(res.body.openInvoices[0].amountDue, 12300);

  //   const res2 = await db.from("api_keys").where({
  //     account_id: 1,
  //     is_canceled: null,
  //   });
  //   assert.equal(res2.length, 0);
  // });
});

suite(styleText("blue", "STATUS"), async () => {
  test("should get 403 when not logged in", async () => {
    const res = await supertest(app).get("/status");
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error, "Admin access required");
    assert.equal(res.body.counts, undefined);
  });

  test("should get 403 when logged in as non-admin", async () => {
    const res = await supertest(app).get("/status?loggedin=1");
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error, "Admin access required");
    assert.equal(res.body.counts, undefined);
  });
});

suite("TESTS", async () => {
  test("swagger schema should be valid", async () => {
    // We stringify and immediately parse the object in order to remove the route() and func() properties, which aren't a part of the OpenAPI spec
    const doc = JSON.parse(JSON.stringify(spec));
    assert.ok(
      typeof doc.openapi === "string" && doc.openapi.startsWith("3."),
      "Must have valid openapi 3.x version",
    );
    assert.ok(doc.info?.title, "Must have info.title");
    assert.ok(doc.info?.version, "Must have info.version");
    assert.ok(
      doc.paths && typeof doc.paths === "object",
      "Must have paths object",
    );

    const resolveRef = (ref: string) => {
      assert.ok(ref.startsWith("#/"), `Invalid ref format: ${ref}`);
      let curr: any = doc;
      for (const part of ref.slice(2).split("/")) {
        assert.ok(
          curr && typeof curr === "object" && part in curr,
          `Cannot resolve $ref: ${ref} (failed at ${part})`,
        );
        curr = curr[part];
      }
    };

    const validateNode = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (typeof node.$ref === "string") {
        resolveRef(node.$ref);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== "$ref") {
          validateNode(value);
        }
      }
    };

    const httpMethods = [
      "get",
      "put",
      "post",
      "delete",
      "options",
      "head",
      "patch",
      "trace",
    ];
    for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
      assert.ok(pathKey.startsWith("/"), `Path must start with '/': ${pathKey}`);
      assert.ok(
        pathItem && typeof pathItem === "object",
        `Path item must be object: ${pathKey}`,
      );
      for (const [method, op] of Object.entries(pathItem as any)) {
        if (httpMethods.includes(method.toLowerCase())) {
          assert.ok(
            op && typeof op === "object",
            `Operation ${method} ${pathKey} must be object`,
          );
          assert.ok(
            (op as any).responses,
            `Operation ${method} ${pathKey} must have responses`,
          );
          assert.ok(
            Object.keys((op as any).responses).length > 0,
            `Operation ${method} ${pathKey} must have at least one response`,
          );
        }
      }
    }

    validateNode(doc);
  });
  // Test fetching matches for first player
  test("player_caches should have one row in player_caches", async () => {
    let data = await getPlayerMatches(120269134, {
      project: ["match_id"],
    });
    assert.equal(data.length, 1);
  });
  test("teamRanking should have team rankings", async () => {
    const { rows } = await db.query(
      "SELECT team_id, rating, wins, losses FROM team_rating",
    );
    // We inserted the pro match twice so expect to update the ratings twice
    const loser = rows.find((row) => row.team_id === 4251435);
    const winner = rows.find((row) => row.team_id === 1375614);
    console.log(loser.rating, winner.rating);
    assert(loser.losses === 2);
    assert(winner.wins === 2);
    assert(loser.rating < winner.rating);
  });
});

suite(styleText("blue", "PLAYERS"), async () => {
  let playerData: any = null;
  before(async () => {
    const res = await supertest(app).get("/api/players/120269134");
    playerData = res.body;
  });
  test("players should have profile data", async () => {
    assert.equal(playerData.profile.account_id, 120269134);
    assert.ok(playerData.profile.personaname);
  });
  test("players should have Dota Plus data", async () => {
    assert.equal(playerData.profile.plus, true);
  });
  test("players should have rank_tier data", async () => {
    assert.equal(playerData.rank_tier, 80);
  });
  test("hero players carry the notable player's name and team", async () => {
    await db.query(
      `INSERT INTO notable_players (account_id, name, team_id, team_name, team_tag)
      VALUES (87382579, 'Test Pro', 15, 'Test Team', 'TT')
      ON CONFLICT (account_id) DO UPDATE SET name = EXCLUDED.name`,
    );
    const res = await supertest(app).get("/api/heroes/107/players");
    const row = res.body.find((r: any) => r.account_id === 87382579);
    assert.ok(row, "the pro match fixture has 87382579 on hero 107");
    assert.equal(row.name, "Test Pro");
    assert.equal(row.team_tag, "TT");
    assert.ok(row.games_played > 0);
  });
  test("players should return 404 for nonexistent player", async () => {
    const res = await supertest(app).get("/api/players/666");
    assert.equal(res.statusCode, 404);
  });
  test("hero last_played_end is when the player's last match on it ended", async () => {
    const heroes = await supertest(app).get("/api/players/120269134/heroes");
    const matches = await supertest(app).get(
      "/api/players/120269134/matches?project=hero_id&project=start_time&project=duration",
    );
    const played = heroes.body.filter((h: any) => h.games > 0);
    assert.ok(played.length > 0);
    for (const hero of played) {
      const onHero = matches.body.filter(
        (m: any) => m.hero_id === hero.hero_id,
      );
      assert.equal(
        hero.last_played,
        Math.max(...onHero.map((m: any) => m.start_time)),
      );
      assert.equal(
        hero.last_played_end,
        Math.max(...onHero.map((m: any) => m.start_time + m.duration)),
      );
    }
  });
});

suite(styleText("blue", "PRIVACY"), async () => {
  test("privacy setting should return one row due to default privacy setting", async () => {
    await db.query(
      "UPDATE players SET fh_unavailable = NULL WHERE account_id = $1",
      ["120269134"],
    );
    const res = await supertest(app).get("/api/players/120269134/matches");
    assert.equal(res.body.length, 1);
  });
  test("privacy setting should return one row due to visible match data", async () => {
    await db.query(
      "UPDATE players SET fh_unavailable = FALSE WHERE account_id = $1",
      ["120269134"],
    );
    const res = await supertest(app).get("/api/players/120269134/matches");
    assert.equal(res.body.length, 1);
  });
  test("privacy setting should return no rows due to hidden match data", async () => {
    await db.query(
      "UPDATE players SET fh_unavailable = TRUE WHERE account_id = $1",
      ["120269134"],
    );
    const res = await supertest(app).get("/api/players/120269134/matches");
    assert.equal(res.body.length, 0);
  });
  test("privacy setting should return no rows in recentMatches due to hidden match data", async () => {
    await db.query(
      "UPDATE players SET fh_unavailable = TRUE WHERE account_id = $1",
      ["120269134"],
    );
    const res = await supertest(app).get(
      "/api/players/120269134/recentMatches",
    );
    assert.equal(res.body.length, 0);
  });
});

suite("PUBLIC MATCH FILTER INDEXES", () => {
  test("the schema has category/cursor indexes and filtered pages are ordered", async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const { rows: indexes } = await client.query(
        "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'public_matches'",
      );
      for (const category of ["game_mode", "lobby_type"]) {
        const index = indexes.find(
          (row) => row.indexname === `public_matches_${category}_match_id_idx`,
        );
        assert.ok(index);
        assert.ok(index.indexdef.includes(`(${category}, match_id DESC)`));
        assert.ok(index.indexdef.includes("avg_rank_tier IS NOT NULL"));
      }
      // Isolated, synthetic rows; rollback so the rest of the suite is unaffected.
      await client.query(`
        INSERT INTO public_matches (match_id, start_time, game_mode, lobby_type, avg_rank_tier)
        VALUES (9000000000001, 100, 22, 7, 30),
               (9000000000002, 110, 22, 7, 30),
               (9000000000003, 120, 22, 7, 30),
               (9000000000004, 110, 22, 7, NULL),
               (9000000000005, 110, 1, 7, 30),
               (9000000000006, 110, 22, 0, 30)
      `);
      const query = buildPublicMatchesQuery({
        start_time_min: "100",
        start_time_max: "120",
        game_mode: "22",
        lobby_type: "7",
        less_than_match_id: "9000000000007",
        limit: "1",
      });
      assert.equal(query.error, undefined);
      const first = await client.query(query.text!, query.values);
      assert.equal(Number(first.rows[0].match_id), 9000000000002);
      const next = buildPublicMatchesQuery({
        start_time_min: "100",
        start_time_max: "120",
        game_mode: "22",
        lobby_type: "7",
        less_than_match_id: String(first.rows[0].match_id),
        limit: "1",
      });
      assert.equal(next.error, undefined);
      const second = await client.query(next.text!, next.values);
      assert.equal(Number(second.rows[0].match_id), 9000000000001);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

suite(styleText("blue", "API ROUTES"), async () => {
  test("api routes visit all routes in spec", async () => {
    const tests: string[][] = [];
    console.log("getting API spec and setting up tests");
    const res = await supertest(app).get("/api");
    const spec = res.body;
    Object.keys(spec.paths).forEach((path) => {
      Object.keys(spec.paths[path]).forEach((verb) => {
        const replacedPath = path
          .replace(/{match_id}/, "1781962623")
          .replace(/{account_id}/, "120269134")
          .replace(/{team_id}/, "15")
          .replace(/{hero_id}/, "1")
          .replace(/{league_id}/, "1")
          .replace(/{field}/, "kills")
          .replace(/{resource}/, "heroes");
        tests.push([path, verb, replacedPath]);
        if (path.includes("{match_id}")) {
          // Also test an unparsed match ID
          tests.push([path, verb, path.replace(/{match_id}/, "3254426673")]);
        }
      });
    });
    for (let t of tests) {
      const [path, verb, replacedPath] = t;
      if (path.indexOf("/explorer") === 0 || path.indexOf("/request") === 0) {
        continue;
      }
      await test(
        `should visit ${replacedPath}`,
        { timeout: 2000 },
        async () => {
          const res = await supertest(app)[verb as HttpVerb](
            // Add query parameters to test search, rankings, benchmarks
            `/api${replacedPath}?q=testsearch&hero_id=1`,
          );
          if (res.statusCode !== 200) {
            console.error(verb, replacedPath, res.body);
          }
          if (replacedPath.startsWith("/admin")) {
            assert.equal(res.statusCode, 403);
          } else if (replacedPath.startsWith("/subscribeSuccess")) {
            assert.equal(res.statusCode, 400);
          } else {
            assert.equal(res.statusCode, 200);
          }
        },
      );
    }
  });
  for (const query of ["1e3", "1.0", "5."]) {
    test(`search should not throw for ${query}`, async () => {
      const res = await supertest(app).get("/api/search").query({ q: query });
      assert.equal(res.statusCode, 200);
      assert.ok(Array.isArray(res.body));
    });
  }
  test("search for a player with an exponential-looking name", async () => {
    const accountId = 120269134;
    const {
      rows: [player],
    } = await db.query(
      "SELECT personaname FROM player_names WHERE account_id = $1",
      [accountId],
    );
    try {
      await db.query(
        "UPDATE player_names SET personaname = $1 WHERE account_id = $2",
        ["1e3", accountId],
      );
      const res = await supertest(app).get("/api/search").query({ q: "1e3" });
      assert.equal(res.statusCode, 200);
      assert.ok(res.body.some((p: User) => p.account_id === accountId));
    } finally {
      await db.query(
        "UPDATE player_names SET personaname = $1 WHERE account_id = $2",
        [player.personaname, accountId],
      );
    }
  });
  test("search for steamid32", async () => {
    const res = await supertest(app).get(`/api/search?q=120269134`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].account_id, 120269134);
  });
  test("search for steamid64", async () => {
    const res = await supertest(app).get(`/api/search?q=76561198080534862`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].account_id, 120269134);
  });
});

suite(styleText("blue", "RATE LIMITING"), async () => {
  before(async () => {
    config.ENABLE_API_LIMIT = "1";
    config.API_FREE_LIMIT = "5";
    await db.query(
      "insert into api_keys(account_id, subscription_id, customer_id, api_key) VALUES ($1, $2, $3, $4)",
      [2, "1", "1", testKey],
    );
  });

  test("should be able to make API calls without key with whitelisted routes unaffected. One call should fail as rate limit is hit. Last ones should succeed as they are whitelisted", async () => {
    await makeWhitelistedRequests("");
    await makeRateCheckedRequests("", 5);
    const res = await supertest(app).get("/api/matches/1781962623");
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.error, "daily api limit exceeded");
    await makeWhitelistedRequests("");
  });

  test("should return user error when using invalid key", async () => {
    const invalidKey = "not_a_key";
    const invResp = await supertest(app).get(
      "/api/matches/1781962623?api_key=" + invalidKey,
    );
    assert.equal(invResp.statusCode, 400);
  });

  test("should be able to make more than 5 calls when using API key", async () => {
    // Try whitelisted routes. Should not increment usage.
    await makeWhitelistedRequests("?api_key=" + testKey);

    // Make calls that count toward limit
    await makeRateCheckedRequests("?api_key=" + testKey, 10);

    // Try a 429. Should not increment usage.
    const tooMany = await supertest(app).get("/gen429?api_key=" + testKey);
    assert.equal(tooMany.statusCode, 429);
    // Try a 500. Should not increment usage.
    const err = await supertest(app).get("/gen500?api_key=" + testKey);
    assert.equal(err.statusCode, 500);

    const { rows } = await db.query("SELECT * from api_key_usage");
    assert.ok(rows);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].usage_count), 10);
  });

  async function makeWhitelistedRequests(key: string) {
    const routes = [
      `/api${key}`, // Docs
      `/api/metadata${key}`, // Login status
    ];
    for (let route of routes) {
      const res = await supertest(app).get(route);
      assert.notEqual(res.statusCode, 429);
    }
  }

  async function makeRateCheckedRequests(key: string, num: number) {
    for (let i = 0; i < num; i++) {
      const res = await supertest(app).get(`/api/matches/1781962623${key}`);
      assert.equal(res.statusCode, 200);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
});

suite(styleText("blue", "REPLAY PARSING"), async () => {
  // The fixture is from 2015 and has no pre_game_duration (the API gives 0 for
  // it), but the replay has the usual 90s of pre-game, so set it for the APM
  const tests = [{ ...detailsApi.result, pre_game_duration: 90 }];
  const matchData = tests[0];
  const expectedApm = (actions: NumberDict) =>
    Math.floor(
      (Object.values(actions).reduce((a, b) => a + b, 0) /
        (matchData.duration + 90)) *
        60,
    );
  before(async () => {
    // The test match is not a pro match, but we set the leagueid to 5399 so we get data in postgres
    // We could do this with a real pro match but we'd have to upload a new replay file
    // This also means it should trigger auto-parse as a "pro match"
    console.log("inserting and parsing:", matchData.match_id);
    const { parseJob } = await insertMatch(matchData, {
      type: "api",
      origin: "scanner",
    });
    assert.ok(parseJob);
    // Duplicate request shouldn't create another job
    const dupe = await addReliableJob(
      { name: "parse", data: { match_id: matchData.match_id } },
      {},
    );
    assert.ok(dupe);
    assert.equal(dupe.id, parseJob.id);
    let notDone = true;
    let tries = 0;
    while (notDone && tries < 60) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      tries += 1;
      console.log("waiting for replay parse... %s", tries);
      const {
        rows: [row],
      } = await db.query("SELECT * FROM queue WHERE type = 'parse' LIMIT 1");
      notDone = Boolean(row);
    }
  });
  test("should have api data in buildMatch", async () => {
    // ensure api data got inserted
    const match = await buildMatch(matchData.match_id, {});
    assert.ok(match);
    assert.ok(match.players);
    assert.ok(match.players[0]);
    assert.equal(match.players[0].kills, 8);
    assert.equal(match.players[0].hero_damage, 12234);
    assert.ok(match.start_time);
  });
  test("should have gcdata in buildMatch", async () => {
    // ensure gcdata got inserted
    const match = (await buildMatch(matchData.match_id, {})) as ParsedMatch;
    assert.ok(match);
    assert.ok(match.players);
    assert.ok(match.players[0]);
    assert.equal(match.players[0].party_size, 10);
    assert.equal(match.replay_salt, 1);
  });
  test("should have parse data in buildMatch", async () => {
    // ensure parse data got inserted
    const match = (await buildMatch(matchData.match_id, {})) as ParsedMatch;
    assert.ok(match);
    assert.ok(match.players);
    assert.ok(match.players[0]);
    assert.equal(match.players[0].killed.npc_dota_creep_badguys_melee, 46);
    assert.ok(match.players[0].lh_t);
    assert.ok(match.players[0].lh_t.length);
    assert.ok(match.teamfights);
    assert.ok(match.teamfights.length);
    assert.ok(match.draft_timings);
    assert.ok(match.radiant_gold_adv);
    assert.ok(match.radiant_gold_adv.length);
    assert.ok(match.players[0].actions_per_min);
    // pre_game_duration stays on the match, not copied into each player
    assert.equal((match.players[0] as AnyDict).pre_game_duration, undefined);
    assert.equal(
      match.players[0].actions_per_min,
      expectedApm(match.players[0].actions),
    );
  });
  test("should have parse match data in postgres", async () => {
    // Assert that the pro data (with parsed info) is in postgres
    const proMatch = await db.query(
      "select * from matches where match_id = $1",
      [matchData.match_id],
    );
    const proMatchPlayers = await db.query(
      "select * from player_matches where match_id = $1",
      [matchData.match_id],
    );
    const picksBans = await db.query("select * from picks_bans");
    const teamMatch = await db.query("select * from team_match");
    const teamRankings = await db.query("select * from team_rating");
    // console.log(proMatch.rows, proMatchPlayers.rows[0], picksBans.rows, teamMatch.rows, teamRankings.rows);
    assert.ok(proMatch.rows.length);
    assert.ok(proMatch.rows[0].chat);
    assert.equal(proMatchPlayers.rows.length, 10);
    assert.ok(proMatchPlayers.rows[0].killed);
    assert.equal(picksBans.rows.length, 20);
    assert.equal(teamMatch.rows.length, 2);
    assert.equal(teamRankings.rows.length, 2);
  });
  test("should have parse data for non-anonymous players in player_caches", async () => {
    const rows = await clickhouse.query(
      "SELECT * FROM player_caches FINAL WHERE match_id = {match_id:Int64}",
      { match_id: matchData.match_id },
    );
    // Assert that parsed data is in player_caches
    assert.ok(rows[0].stuns);

    // Assert that gc data is in player_caches
    assert.ok(rows[0].party_size);

    // Assert that the APM in player_caches counts the pre-game too
    const match = (await buildMatch(matchData.match_id, {})) as ParsedMatch;
    rows.forEach((row: AnyDict) => {
      const player = match.players.find(
        (p) => p.player_slot === row.player_slot,
      );
      assert.ok(player);
      assert.equal(row.actions_per_min, expectedApm(player.actions));
    });

    // There should be 7 rows in player_caches for this match since there are 3 anonymous players
    assert.equal(rows.length, 7);

    // Verify ClickHouse SQL filtering and aggregation endpoints return expected data
    const accountId = 120269134;
    await db.query(
      "UPDATE players SET fh_unavailable = FALSE WHERE account_id = $1",
      [String(accountId)],
    );
    const matchesChRes = await supertest(app).get(
      `/api/players/${accountId}/matches?api_key=${testKey}`,
    );
    assert.equal(matchesChRes.statusCode, 200);
    assert.equal(matchesChRes.body.length, 1);

    const recentChRes = await supertest(app).get(
      `/api/players/${accountId}/recentMatches?api_key=${testKey}`,
    );
    assert.equal(recentChRes.statusCode, 200);
    assert.equal(recentChRes.body.length, 1);

    const wlRes = await supertest(app).get(
      `/api/players/${accountId}/wl?api_key=${testKey}`,
    );
    assert.equal(wlRes.statusCode, 200);
    assert.equal(wlRes.body.win, 1);
    assert.equal(wlRes.body.lose, 0);

    const wlFilteredRes = await supertest(app).get(
      `/api/players/${accountId}/wl?win=0&api_key=${testKey}`,
    );
    assert.equal(wlFilteredRes.statusCode, 200);
    assert.equal(wlFilteredRes.body.win, 0);
    assert.equal(wlFilteredRes.body.lose, 0);

    const totalsRes = await supertest(app).get(
      `/api/players/${accountId}/totals?api_key=${testKey}`,
    );
    assert.equal(totalsRes.statusCode, 200);
    const killsTotal = totalsRes.body.find((t: any) => t.field === "kills");
    assert.equal(killsTotal.n, 1);
    assert.equal(killsTotal.sum, 8);

    const countsRes = await supertest(app).get(
      `/api/players/${accountId}/counts?api_key=${testKey}`,
    );
    assert.equal(countsRes.statusCode, 200);
    assert.equal(countsRes.body.game_mode["22"].games, 1);
    assert.equal(countsRes.body.game_mode["22"].win, 1);
    assert.equal(countsRes.body.is_radiant["1"].games, 1);

    const heroesRes = await supertest(app).get(
      `/api/players/${accountId}/heroes?api_key=${testKey}`,
    );
    assert.equal(heroesRes.statusCode, 200);
    const playedHero = heroesRes.body.find((h: any) => h.hero_id === 100);
    assert.equal(playedHero.games, 1);
    assert.equal(playedHero.win, 1);

    const peersRes = await supertest(app).get(
      `/api/players/${accountId}/peers?api_key=${testKey}`,
    );
    assert.equal(peersRes.statusCode, 200);
    assert.ok(peersRes.body.length > 0);

    const histRes = await supertest(app).get(
      `/api/players/${accountId}/histograms/kills?api_key=${testKey}`,
    );
    assert.equal(histRes.statusCode, 200);
    assert.equal(
      histRes.body.reduce((acc: number, b: any) => acc + b.games, 0),
      1,
    );

    const wcRes = await supertest(app).get(
      `/api/players/${accountId}/wordcloud?api_key=${testKey}`,
    );
    assert.equal(wcRes.statusCode, 200);
    assert.equal(wcRes.body.my_word_counts.mad, 3);
    assert.equal(wcRes.body.all_word_counts.huskar, 8);
  });
});

/*
describe(styleText("blue", 'generateMatchups'), () => {
  it('should generate matchups', () => {
    // in this sample match
    // 1,6,52,59,105:46,73,75,100,104:1
    // dire:radiant, radiant won
    const keys = utility.generateMatchups(detailsApi.result, 5);
    // sum of 5cN for n from 0 to 5, squared to account for all pairwise matchups
    const combs5 = (1 + 5 + 10 + 10 + 5 + 1) ** 2;
    assert.equal(keys.length, combs5);
    keys.forEach((k) => {
      redis.hincrby('matchups', k, 1);
    });
    const funcs = [
      async function zeroVzero() {
        const res = await supertest(app).get('/api/matchups').expect(200);
        assert.equal(res.body.t0, 1);
        assert.equal(res.body.t1, 0);
      },
      async function oneVzeroRight() {
        const res = await supertest(app).get('/api/matchups?t1=1').expect(200);
        assert.equal(res.body.t0, 1);
        assert.equal(res.body.t1, 0);
      },
      async function oneVzero() {
        const res = await supertest(app).get('/api/matchups?t0=1').expect(200);
        assert.equal(res.body.t0, 0);
        assert.equal(res.body.t1, 1);
      },
      async function oneVzero2() {
        const res = await supertest(app).get('/api/matchups?t0=6').expect(200);
        assert.equal(res.body.t0, 0);
        assert.equal(res.body.t1, 1);
      },
      async function oneVzero3() {
        const res = await supertest(app).get('/api/matchups?t0=46').expect(200);
        assert.equal(res.body.t0, 1);
        assert.equal(res.body.t1, 0);
      },
      async function oneVone() {
        const res = await supertest(app).get('/api/matchups?t0=1&t1=46').expect(200);
        assert.equal(res.body.t0, 0);
        assert.equal(res.body.t1, 1);
      },
      async function oneVoneInvert() {
        const res = await supertest(app).get('/api/matchups?t0=46&t1=1').expect(200);
        assert.equal(res.body.t0, 1);
        assert.equal(res.body.t1, 0);
      },
    ];
  });
});
*/
after(() => {
  process.exit(0);
});
