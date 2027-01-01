import { createHash } from "node:crypto";
import { Client } from "pg";
import type { ClientConfig, FieldDef, QueryConfig, QueryResult } from "pg";
import {
  generateSqlFromQuestion,
  repairSqlFromError,
} from "./explorerLlm.ts";
import type { GeneratedSql, LlmConfig } from "./explorerLlm.ts";
import { SqlGuardError, validateAndWrapSql } from "./explorerSqlGuard.ts";

// Thrown when too many explorer queries are already running
export class ExplorerBusyError extends Error {}

// Thrown when a natural language query cannot be executed safely or fails after retry
export class QueryExecutionError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 422) {
    super(message);
    this.name = "QueryExecutionError";
    this.statusCode = statusCode;
  }
}

// Explorer queries currently in flight in this process
let active = 0;

/**
 * Runs one user-supplied query for the /explorer or /query endpoint.
 *
 * Every query gets its own database connection, so nothing a query does to its
 * session (SET, temp tables, open transactions, ...) can reach another request,
 * and the statement_timeout from the connection config can't be lifted.
 *
 * Without a pool there is nothing limiting concurrency, so at most
 * maxConcurrent queries run at once per process. Further requests are rejected
 * immediately rather than queued.
 */
export async function runExplorerQuery(
  config: ClientConfig,
  sql: string,
  maxConcurrent: number,
): Promise<QueryResult> {
  if (active >= maxConcurrent) {
    throw new ExplorerBusyError("explorer is busy, try again shortly");
  }
  active += 1;
  const client = new Client(config);
  // Errors on a connection with no query in flight (e.g. the server closing
  // it) are emitted as events and would crash the process if unhandled
  client.on("error", () => {});
  try {
    await client.connect();
    // queryMode "extended" makes node-postgres use the extended protocol,
    // where the server accepts exactly one statement per request. That rules
    // out "SET statement_timeout=0; ..." style input, which the default simple
    // protocol allows. (Passing an empty values array is not enough,
    // node-postgres still uses the simple protocol then.)
    // @types/pg doesn't declare queryMode yet, hence the cast.
    const result = await client.query({
      text: sql,
      queryMode: "extended",
    } as QueryConfig);
    await client.end();
    return result;
  } catch (e) {
    // Don't wait for the connection to close: after a client-side
    // query_timeout the server may still be running the query, and closing
    // waits for it. The server cancels it at statement_timeout.
    client.end().catch(() => {});
    throw e;
  } finally {
    active -= 1;
  }
}

export interface NaturalLanguageQueryOptions {
  question: string;
  maxRows: number;
  pgConfig: ClientConfig;
  llmConfig: LlmConfig;
  maxConcurrent: number;
  sqlCacheSeconds: number;
  resultCacheSeconds: number;
  runQuery?: typeof runExplorerQuery;
  generateSql?: typeof generateSqlFromQuestion;
  repairSql?: typeof repairSqlFromError;
  cache?: {
    get: (key: string) => Promise<string | null>;
    setex: (key: string, seconds: number, value: string) => Promise<unknown>;
  };
  onMetric?: (name: MetricName) => void;
}

export interface NaturalLanguageQueryResult {
  question: string;
  sql: string;
  explanation: string;
  rows: any[];
  fields: Pick<FieldDef, "name" | "dataTypeID">[];
  rowCount: number;
  cached: boolean;
}

const RELATIVE_TIME_RE =
  /\b(today|yesterday|this week|last week|this month|last month|recent|latest|current|now|past \d+|last \d+)\b/i;

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function normalizeQuestion(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, " ");
}

function isRetryablePgError(e: any): boolean {
  if (typeof e?.severity !== "string") {
    return false;
  }
  // Do not retry timeouts (57014 = query_canceled) or permission denied (42501)
  if (e?.code === "57014" || e?.code === "42501") {
    return false;
  }
  return true;
}

function isTimeoutError(e: any): boolean {
  return e?.code === "57014" || e?.message === "Query read timeout";
}

async function safeCacheGet(
  cache: NonNullable<NaturalLanguageQueryOptions["cache"]>,
  key: string,
): Promise<string | null> {
  try {
    return await cache.get(key);
  } catch {
    return null;
  }
}

async function safeCacheSet(
  cache: NonNullable<NaturalLanguageQueryOptions["cache"]>,
  key: string,
  seconds: number,
  value: string,
): Promise<void> {
  if (seconds <= 0) {
    return;
  }
  try {
    await cache.setex(key, seconds, value);
  } catch {
    // Best-effort caching
  }
}

export async function runNaturalLanguageQuery(
  opts: NaturalLanguageQueryOptions,
): Promise<NaturalLanguageQueryResult> {
  const {
    question,
    maxRows,
    pgConfig,
    llmConfig,
    maxConcurrent,
    sqlCacheSeconds,
    resultCacheSeconds,
    runQuery = runExplorerQuery,
    generateSql = generateSqlFromQuestion,
    repairSql = repairSqlFromError,
    cache,
    onMetric = () => {},
  } = opts;

  onMetric("query_nl");

  const normQuestion = normalizeQuestion(question);
  const sqlCacheKey = `query:sql:${sha256(normQuestion)}`;
  const effectiveSqlTtl = RELATIVE_TIME_RE.test(normQuestion)
    ? Math.min(sqlCacheSeconds, 3600)
    : sqlCacheSeconds;

  let generated: GeneratedSql | null = null;
  let fromSqlCache = false;
  if (cache && sqlCacheSeconds > 0) {
    const cachedSqlRaw = await safeCacheGet(cache, sqlCacheKey);
    if (cachedSqlRaw) {
      try {
        const parsed = JSON.parse(cachedSqlRaw);
        if (typeof parsed?.sql === "string" && parsed.sql.trim()) {
          generated = {
            sql: parsed.sql,
            explanation:
              typeof parsed.explanation === "string" ? parsed.explanation : "",
          };
          fromSqlCache = true;
        }
      } catch {
        // Ignore corrupt cache entry
      }
    }
  }

  if (!generated) {
    onMetric("query_nl_llm_call");
    generated = await generateSql(question, llmConfig);
  }

  let guardedSql: string;
  try {
    guardedSql = validateAndWrapSql(generated.sql, maxRows);
  } catch (e) {
    if (e instanceof SqlGuardError) {
      onMetric("query_nl_guard_reject");
      throw new QueryExecutionError(
        `generated query rejected: ${e.message}`,
        422,
      );
    }
    throw e;
  }

  const resCacheKey = `query:res:${sha256(guardedSql)}`;
  if (cache && resultCacheSeconds > 0) {
    const cachedResRaw = await safeCacheGet(cache, resCacheKey);
    if (cachedResRaw) {
      try {
        const parsed = JSON.parse(cachedResRaw);
        if (Array.isArray(parsed?.rows)) {
          onMetric("query_nl_cache_hit");
          return {
            question,
            sql: guardedSql,
            explanation: generated.explanation,
            rows: parsed.rows,
            fields: Array.isArray(parsed.fields) ? parsed.fields : [],
            rowCount: parsed.rows.length,
            cached: true,
          };
        }
      } catch {
        // Ignore corrupt cache entry
      }
    }
  }

  let queryResult: QueryResult;
  try {
    queryResult = await runQuery(pgConfig, guardedSql, maxConcurrent);
  } catch (e: any) {
    if (e instanceof ExplorerBusyError) {
      throw e;
    }
    if (isTimeoutError(e)) {
      onMetric("query_nl_timeout");
      throw new QueryExecutionError(
        "query timed out; try narrowing the date range or filters",
        504,
      );
    }
    if (isRetryablePgError(e)) {
      // Attempt a single LLM self-repair pass
      onMetric("query_nl_llm_retry");
      const repaired = await repairSql(
        question,
        guardedSql,
        String(e),
        llmConfig,
      );
      try {
        guardedSql = validateAndWrapSql(repaired.sql, maxRows);
      } catch (guardErr) {
        if (guardErr instanceof SqlGuardError) {
          onMetric("query_nl_guard_reject");
          throw new QueryExecutionError(
            `repaired query rejected: ${guardErr.message}`,
            422,
          );
        }
        throw guardErr;
      }
      generated = repaired;
      fromSqlCache = false;
      try {
        queryResult = await runQuery(pgConfig, guardedSql, maxConcurrent);
      } catch (retryErr: any) {
        if (retryErr instanceof ExplorerBusyError) {
          throw retryErr;
        }
        if (isTimeoutError(retryErr)) {
          onMetric("query_nl_timeout");
          throw new QueryExecutionError(
            "query timed out; try narrowing the date range or filters",
            504,
          );
        }
        if (typeof retryErr?.severity === "string") {
          throw new QueryExecutionError(
            `could not execute generated query: ${String(retryErr)}`,
            422,
          );
        }
        throw retryErr;
      }
    } else if (typeof e?.severity === "string") {
      throw new QueryExecutionError(
        `query not permitted: ${String(e)}`,
        422,
      );
    } else {
      throw e;
    }
  }

  const fields = (queryResult.fields || []).map((f) => ({
    name: f.name,
    dataTypeID: f.dataTypeID,
  }));
  const rows = queryResult.rows || [];

  // Cache validated SQL and results (best-effort)
  if (cache) {
    if (!fromSqlCache) {
      await safeCacheSet(
        cache,
        sqlCacheKey,
        effectiveSqlTtl,
        JSON.stringify({
          sql: generated.sql,
          explanation: generated.explanation,
        }),
      );
    }
    const finalResCacheKey = `query:res:${sha256(guardedSql)}`;
    await safeCacheSet(
      cache,
      finalResCacheKey,
      resultCacheSeconds,
      JSON.stringify({ rows, fields }),
    );
  }

  return {
    question,
    sql: guardedSql,
    explanation: generated.explanation,
    rows,
    fields,
    rowCount: rows.length,
    cached: false,
  };
}
