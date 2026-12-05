import { Client } from "pg";
import type { ClientConfig, QueryConfig, QueryResult } from "pg";

// Thrown when too many explorer queries are already running
export class ExplorerBusyError extends Error {}

// Explorer queries currently in flight in this process
let active = 0;

/**
 * Runs one user-supplied query for the /explorer endpoint.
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
