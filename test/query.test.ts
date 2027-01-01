import assert from "node:assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, suite, test } from "node:test";
import { validateAndWrapSql, SqlGuardError } from "../svc/util/explorerSqlGuard.ts";
import {
  generateSqlFromQuestion,
  repairSqlFromError,
  LlmNotConfiguredError,
  LlmTimeoutError,
  LlmUnavailableError,
  UnanswerableQuestionError,
} from "../svc/util/explorerLlm.ts";
import {
  runNaturalLanguageQuery,
  QueryExecutionError,
} from "../svc/util/explorer.ts";
import {
  READONLY_TABLES,
  READONLY_SCHEMA_DDL,
  buildExplorerSystemPrompt,
} from "../svc/util/explorerSchema.ts";

suite("explorerSchema", () => {
  test("reads the 12 readonly tables and their DDL from sql/create_tables.sql", () => {
    const expected = [
      "matches",
      "player_matches",
      "heroes",
      "leagues",
      "items",
      "teams",
      "team_match",
      "match_patch",
      "picks_bans",
      "notable_players",
      "public_matches",
      "team_rating",
    ];
    assert.equal(READONLY_TABLES.size, expected.length);
    for (const t of expected) {
      assert.ok(READONLY_TABLES.has(t), `missing readonly table ${t}`);
      assert.match(
        READONLY_SCHEMA_DDL,
        new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${t}\\b`, "i"),
        `missing DDL for ${t}`,
      );
    }
    assert.ok(!READONLY_TABLES.has("players"));
    assert.ok(!READONLY_TABLES.has("api_keys"));
    assert.doesNotMatch(
      READONLY_SCHEMA_DDL,
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?api_keys\b/i,
    );
    assert.doesNotMatch(
      READONLY_SCHEMA_DDL,
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?players\b/i,
    );
    assert.doesNotMatch(
      READONLY_SCHEMA_DDL,
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?subscriptions\b/i,
    );
  });

  test("system prompt embeds current UTC timestamp", () => {
    const prompt = buildExplorerSystemPrompt(new Date("2026-01-02T03:04:05Z"));
    assert.ok(prompt.includes("2026-01-02T03:04:05.000Z"));
  });
});

suite("explorerSqlGuard", () => {
  test("allows valid pro-match SELECT with joins, CTEs, and EXTRACT", () => {
    const sql = `
      WITH pro_games AS (
        SELECT m.match_id, m.radiant_win, m.start_time
        FROM public.matches m
        JOIN leagues l ON l.leagueid = m.leagueid
        JOIN match_patch mp ON mp.match_id = m.match_id
        WHERE l.tier IN ('professional', 'premium')
          AND m.start_time >= EXTRACT(EPOCH FROM TIMESTAMP '2025-01-01')::bigint
      )
      SELECT h.localized_name, COUNT(*) AS games
      FROM pro_games pg
      JOIN player_matches pm ON pm.match_id = pg.match_id
      JOIN heroes h ON h.id = pm.hero_id
      GROUP BY h.localized_name
      ORDER BY games DESC
      LIMIT 10;
    `;
    const validated = validateAndWrapSql(sql, 100);
    assert.ok(validated.includes("LIMIT 10"));
    assert.ok(!validated.endsWith(";"));
  });

  test("appends LIMIT when missing and clamps oversized LIMIT", () => {
    const noLimit = validateAndWrapSql("SELECT match_id FROM matches", 50);
    assert.match(noLimit, /LIMIT 50$/);

    const bigLimit = validateAndWrapSql(
      "SELECT match_id FROM matches ORDER BY match_id DESC LIMIT 5000",
      100,
    );
    assert.ok(bigLimit.includes("LIMIT 100"));
    assert.ok(!bigLimit.includes("5000"));

    const limitAll = validateAndWrapSql(
      "SELECT match_id FROM matches LIMIT ALL",
      25,
    );
    assert.ok(limitAll.includes("LIMIT 25"));
  });

  test("strips markdown code fences and SQL comments", () => {
    const sql = "```sql\n-- top matches\nSELECT match_id FROM matches /* ok */ LIMIT 5\n```";
    const validated = validateAndWrapSql(sql, 50);
    assert.ok(validated.startsWith("SELECT match_id FROM matches"));
    assert.ok(validated.includes("LIMIT 5"));
  });

  test("allows keywords inside string literals", () => {
    const sql =
      "SELECT name FROM teams WHERE name ILIKE '%DROP TABLE api_keys%' LIMIT 5";
    const validated = validateAndWrapSql(sql, 50);
    assert.ok(validated.includes("DROP TABLE api_keys"));
  });

  test("rejects tables outside readonly role", () => {
    const disallowed = [
      "SELECT * FROM players",
      "SELECT * FROM api_keys",
      "SELECT * FROM subscriptions",
      "SELECT m.match_id FROM matches m JOIN players p ON p.account_id = m.radiant_captain",
      "SELECT * FROM matches, api_keys",
      "SELECT * FROM pg_catalog.pg_tables",
      "SELECT * FROM information_schema.columns",
      "SELECT * FROM other_schema.matches",
    ];
    for (const q of disallowed) {
      assert.throws(() => validateAndWrapSql(q, 50), SqlGuardError, q);
    }
  });

  test("rejects non-SELECT, multi-statement, locking, dollar quotes, and dangerous functions", () => {
    const badQueries = [
      "",
      "DELETE FROM matches",
      "UPDATE matches SET radiant_win = true",
      "INSERT INTO teams(team_id) VALUES (1)",
      "SET statement_timeout = 0",
      "EXPLAIN ANALYZE SELECT * FROM matches",
      "SELECT * INTO temp_t FROM matches",
      "SELECT * FROM matches; SELECT * FROM heroes",
      "SELECT * FROM matches FOR UPDATE",
      "SELECT pg_sleep(10) FROM matches",
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT $$hello$$ FROM matches",
      "SELECT * FROM matches /* unclosed",
    ];
    for (const q of badQueries) {
      assert.throws(() => validateAndWrapSql(q, 50), SqlGuardError, q);
    }
  });
});

suite("explorerLlm (OpenAI-compatible client)", () => {
  let server: http.Server;
  let baseUrl: string;
  let nextHandler: (
    req: http.IncomingMessage,
    body: any,
    res: http.ServerResponse,
  ) => void;

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        nextHandler(req, body, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("throws LlmNotConfiguredError when apiUrl is empty", async () => {
    await assert.rejects(
      () =>
        generateSqlFromQuestion("top heroes", {
          apiUrl: "",
          apiKey: "",
          model: "test",
          timeoutMs: 1000,
        }),
      LlmNotConfiguredError,
    );
  });

  test("sends OpenAI-compatible chat completion and parses SQL response", async () => {
    let receivedAuth = "";
    let receivedModel = "";
    let receivedUrl = "";
    nextHandler = (req, body, res) => {
      receivedAuth = req.headers.authorization || "";
      receivedModel = body.model;
      receivedUrl = req.url || "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  can_answer: true,
                  sql: "SELECT localized_name FROM heroes LIMIT 5",
                  explanation: "Lists 5 heroes.",
                }),
              },
            },
          ],
        }),
      );
    };

    const result = await generateSqlFromQuestion("list 5 heroes", {
      apiUrl: baseUrl,
      apiKey: "sk-test",
      model: "test-model",
      timeoutMs: 2000,
    });
    assert.equal(receivedUrl, "/v1/chat/completions");
    assert.equal(receivedAuth, "Bearer sk-test");
    assert.equal(receivedModel, "test-model");
    assert.equal(result.sql, "SELECT localized_name FROM heroes LIMIT 5");
    assert.equal(result.explanation, "Lists 5 heroes.");
  });

  test("throws UnanswerableQuestionError when LLM returns can_answer: false", async () => {
    nextHandler = (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  can_answer: false,
                  reason: "API keys are not accessible.",
                }),
              },
            },
          ],
        }),
      );
    };

    await assert.rejects(
      () =>
        generateSqlFromQuestion("show me all api keys", {
          apiUrl: baseUrl,
          apiKey: "",
          model: "test-model",
          timeoutMs: 2000,
        }),
      UnanswerableQuestionError,
    );
  });

  test("throws LlmUnavailableError on upstream HTTP 500", async () => {
    nextHandler = (_req, _body, res) => {
      res.writeHead(500);
      res.end("boom");
    };
    await assert.rejects(
      () =>
        generateSqlFromQuestion("top teams", {
          apiUrl: baseUrl,
          apiKey: "",
          model: "test-model",
          timeoutMs: 2000,
        }),
      LlmUnavailableError,
    );
  });

  test("throws LlmTimeoutError when upstream exceeds timeoutMs", async () => {
    nextHandler = (_req, _body, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("{}");
        }
      }, 200);
    };
    await assert.rejects(
      () =>
        generateSqlFromQuestion("top teams", {
          apiUrl: baseUrl,
          apiKey: "",
          model: "test-model",
          timeoutMs: 30,
        }),
      LlmTimeoutError,
    );
  });

  test("repairSqlFromError sends error context and returns fixed SQL", async () => {
    let messageCount = 0;
    nextHandler = (_req, body, res) => {
      messageCount = body.messages.length;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  can_answer: true,
                  sql: "SELECT name FROM teams LIMIT 5",
                  explanation: "Fixed column name.",
                }),
              },
            },
          ],
        }),
      );
    };

    const repaired = await repairSqlFromError(
      "top teams",
      "SELECT team_name FROM teams LIMIT 5",
      'column "team_name" does not exist',
      {
        apiUrl: baseUrl,
        apiKey: "",
        model: "test-model",
        timeoutMs: 2000,
      },
    );
    assert.equal(messageCount, 4);
    assert.equal(repaired.sql, "SELECT name FROM teams LIMIT 5");
  });
});

suite("runNaturalLanguageQuery orchestration", () => {
  function makeMemoryCache() {
    const store = new Map<string, string>();
    return {
      get: async (k: string) => store.get(k) ?? null,
      setex: async (k: string, _s: number, v: string) => {
        store.set(k, v);
        return "OK";
      },
    };
  }

  const dummyLlmConfig = {
    apiUrl: "http://example.invalid/v1",
    apiKey: "",
    model: "test",
    timeoutMs: 1000,
  };

  test("caches SQL and results across repeated identical questions", async () => {
    const cache = makeMemoryCache();
    let llmCalls = 0;
    let dbCalls = 0;

    const opts = {
      question: "Top 3 teams by rating",
      maxRows: 50,
      pgConfig: {},
      llmConfig: dummyLlmConfig,
      maxConcurrent: 2,
      sqlCacheSeconds: 3600,
      resultCacheSeconds: 600,
      cache,
      generateSql: async () => {
        llmCalls += 1;
        return {
          sql: "SELECT t.name, tr.rating FROM team_rating tr JOIN teams t USING(team_id) ORDER BY tr.rating DESC LIMIT 3",
          explanation: "Top 3 teams ordered by rating.",
        };
      },
      runQuery: async () => {
        dbCalls += 1;
        return {
          rows: [{ name: "Team Spirit", rating: 1650 }],
          fields: [
            { name: "name", dataTypeID: 25 },
            { name: "rating", dataTypeID: 700 },
          ],
        } as any;
      },
    };

    const first = await runNaturalLanguageQuery(opts);
    assert.equal(first.cached, false);
    assert.equal(first.rowCount, 1);
    assert.equal(llmCalls, 1);
    assert.equal(dbCalls, 1);

    const second = await runNaturalLanguageQuery({
      ...opts,
      question: "  top 3   teams by rating ",
    });
    assert.equal(second.cached, true);
    assert.equal(second.rowCount, 1);
    assert.equal(llmCalls, 1);
    assert.equal(dbCalls, 1);
  });

  test("blocks disallowed tables before touching Postgres", async () => {
    let dbCalls = 0;
    await assert.rejects(
      () =>
        runNaturalLanguageQuery({
          question: "show api keys",
          maxRows: 10,
          pgConfig: {},
          llmConfig: dummyLlmConfig,
          maxConcurrent: 2,
          sqlCacheSeconds: 0,
          resultCacheSeconds: 0,
          cache: makeMemoryCache(),
          generateSql: async () => ({
            sql: "SELECT api_key FROM api_keys LIMIT 10",
            explanation: "bad",
          }),
          runQuery: async () => {
            dbCalls += 1;
            return { rows: [], fields: [] } as any;
          },
        }),
      (err: any) =>
        err instanceof QueryExecutionError && err.statusCode === 422,
    );
    assert.equal(dbCalls, 0);
  });

  test("retries once via repairSql on retryable Postgres error", async () => {
    let dbCalls = 0;
    let repairCalls = 0;

    const result = await runNaturalLanguageQuery({
      question: "list teams",
      maxRows: 10,
      pgConfig: {},
      llmConfig: dummyLlmConfig,
      maxConcurrent: 2,
      sqlCacheSeconds: 0,
      resultCacheSeconds: 0,
      cache: makeMemoryCache(),
      generateSql: async () => ({
        sql: "SELECT bad_col FROM teams LIMIT 5",
        explanation: "initial",
      }),
      repairSql: async () => {
        repairCalls += 1;
        return {
          sql: "SELECT name FROM teams LIMIT 5",
          explanation: "repaired",
        };
      },
      runQuery: async (_cfg, sql) => {
        dbCalls += 1;
        if (sql.includes("bad_col")) {
          const err: any = new Error('column "bad_col" does not exist');
          err.severity = "ERROR";
          err.code = "42703";
          throw err;
        }
        return {
          rows: [{ name: "OG" }],
          fields: [{ name: "name", dataTypeID: 25 }],
        } as any;
      },
    });

    assert.equal(repairCalls, 1);
    assert.equal(dbCalls, 2);
    assert.equal(result.rows[0].name, "OG");
    assert.equal(result.explanation, "repaired");
  });

  test("returns 504 on Postgres timeout without retrying", async () => {
    let repairCalls = 0;
    await assert.rejects(
      () =>
        runNaturalLanguageQuery({
          question: "heavy query",
          maxRows: 10,
          pgConfig: {},
          llmConfig: dummyLlmConfig,
          maxConcurrent: 2,
          sqlCacheSeconds: 0,
          resultCacheSeconds: 0,
          cache: makeMemoryCache(),
          generateSql: async () => ({
            sql: "SELECT match_id FROM matches LIMIT 10",
            explanation: "heavy",
          }),
          repairSql: async () => {
            repairCalls += 1;
            return { sql: "SELECT 1", explanation: "" };
          },
          runQuery: async () => {
            const err: any = new Error("canceling statement due to statement timeout");
            err.severity = "ERROR";
            err.code = "57014";
            throw err;
          },
        }),
      (err: any) =>
        err instanceof QueryExecutionError && err.statusCode === 504,
    );
    assert.equal(repairCalls, 0);
  });
});
