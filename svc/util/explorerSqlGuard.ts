import { READONLY_TABLES } from "./explorerSchema.ts";

export class SqlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlGuardError";
  }
}

type TokenKind = "word" | "quoted_ident" | "string" | "number" | "punct";

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
  start: number;
  end: number;
}

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "ALTER",
  "CREATE",
  "TRUNCATE",
  "GRANT",
  "REVOKE",
  "COPY",
  "SET",
  "RESET",
  "SHOW",
  "DO",
  "CALL",
  "EXECUTE",
  "PREPARE",
  "DEALLOCATE",
  "LOCK",
  "VACUUM",
  "ANALYZE",
  "CLUSTER",
  "REINDEX",
  "EXPLAIN",
  "LISTEN",
  "UNLISTEN",
  "NOTIFY",
  "LOAD",
  "MERGE",
  "INTO",
]);

const FORBIDDEN_IDENTIFIERS = new Set([
  "pg_catalog",
  "information_schema",
  "pg_temp",
  "pg_toast",
  "pg_sleep",
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_stat_file",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "lo_import",
  "lo_export",
  "lo_get",
  "lo_put",
  "dblink",
  "dblink_connect",
  "query_to_xml",
  "set_config",
  "current_setting",
]);

const FROM_CLAUSE_TERMINATORS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "WINDOW",
  "FOR",
  "ON",
  "USING",
]);

const JOIN_MODIFIERS = new Set([
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "NATURAL",
  "LATERAL",
]);

function stripMarkdownFences(sql: string): string {
  const trimmed = sql.trim();
  const fenceMatch = trimmed.match(/^```(?:sql|postgresql|postgres)?\s*([\s\S]*?)```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * Strips SQL comments and tokenizes PostgreSQL syntax while respecting
 * single-quoted strings and double-quoted identifiers.
 */
function tokenizeAndClean(sql: string): { tokens: Token[]; cleaned: string } {
  const tokens: Token[] = [];
  const cleanedParts: string[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      cleanedParts.push(ch);
      i += 1;
      continue;
    }

    // Line comment --
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") {
        i += 1;
      }
      cleanedParts.push(" ");
      continue;
    }

    // Block comment /* ... */ (supports nesting in PostgreSQL)
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth !== 0) {
        throw new SqlGuardError("unclosed block comment");
      }
      cleanedParts.push(" ");
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$ or $$...$$) - disallow
    if (ch === "$") {
      const rest = sql.slice(i);
      if (/^\$[A-Za-z_0-9]*\$/.test(rest)) {
        throw new SqlGuardError("dollar-quoted strings are not permitted");
      }
    }

    // E'...' escape string literal or standard '...' string literal
    if (
      ch === "'" ||
      ((ch === "E" || ch === "e") && sql[i + 1] === "'")
    ) {
      const isEscape = ch !== "'";
      const start = cleanedParts.join("").length;
      let raw = "";
      if (isEscape) {
        raw += ch;
        i += 1;
      }
      raw += "'";
      i += 1;
      let closed = false;
      while (i < n) {
        const c = sql[i];
        raw += c;
        if (isEscape && c === "\\" && i + 1 < n) {
          i += 1;
          raw += sql[i];
          i += 1;
          continue;
        }
        if (c === "'") {
          if (sql[i + 1] === "'") {
            raw += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new SqlGuardError("unclosed string literal");
      }
      cleanedParts.push(raw);
      tokens.push({
        kind: "string",
        value: raw,
        upper: raw,
        start,
        end: start + raw.length,
      });
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      const start = cleanedParts.join("").length;
      let raw = '"';
      let ident = "";
      i += 1;
      let closed = false;
      while (i < n) {
        const c = sql[i];
        raw += c;
        if (c === '"') {
          if (sql[i + 1] === '"') {
            raw += '"';
            ident += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        ident += c;
        i += 1;
      }
      if (!closed) {
        throw new SqlGuardError("unclosed quoted identifier");
      }
      cleanedParts.push(raw);
      tokens.push({
        kind: "quoted_ident",
        value: ident,
        upper: ident.toUpperCase(),
        start,
        end: start + raw.length,
      });
      continue;
    }

    // Number
    if (/[0-9]/.test(ch)) {
      const start = cleanedParts.join("").length;
      let raw = "";
      while (i < n && /[0-9.]/.test(sql[i])) {
        raw += sql[i];
        i += 1;
      }
      cleanedParts.push(raw);
      tokens.push({
        kind: "number",
        value: raw,
        upper: raw,
        start,
        end: start + raw.length,
      });
      continue;
    }

    // Word / unquoted identifier
    if (/[A-Za-z_]/.test(ch)) {
      const start = cleanedParts.join("").length;
      let raw = "";
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) {
        raw += sql[i];
        i += 1;
      }
      cleanedParts.push(raw);
      tokens.push({
        kind: "word",
        value: raw,
        upper: raw.toUpperCase(),
        start,
        end: start + raw.length,
      });
      continue;
    }

    // Punctuation / operators
    const start = cleanedParts.join("").length;
    cleanedParts.push(ch);
    tokens.push({
      kind: "punct",
      value: ch,
      upper: ch,
      start,
      end: start + 1,
    });
    i += 1;
  }

  return { tokens, cleaned: cleanedParts.join("").trim() };
}

function isIdentToken(tok: Token | undefined): tok is Token {
  return Boolean(
    tok && (tok.kind === "word" || tok.kind === "quoted_ident"),
  );
}

/**
 * Extracts CTE names defined via WITH [RECURSIVE] name AS (...)
 */
function extractCteNames(tokens: Token[]): Set<string> {
  const ctes = new Set<string>();
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].kind === "word" && tokens[i].upper === "WITH") {
      i += 1;
      if (tokens[i]?.kind === "word" && tokens[i].upper === "RECURSIVE") {
        i += 1;
      }
      // Parse comma-separated CTE definitions
      while (i < tokens.length) {
        if (!isIdentToken(tokens[i])) {
          break;
        }
        const cteName = tokens[i].value.toLowerCase();
        i += 1;
        // Optional column list: (col1, col2)
        if (tokens[i]?.value === "(") {
          let depth = 1;
          i += 1;
          while (i < tokens.length && depth > 0) {
            if (tokens[i].value === "(") depth += 1;
            else if (tokens[i].value === ")") depth -= 1;
            i += 1;
          }
        }
        if (tokens[i]?.kind !== "word" || tokens[i].upper !== "AS") {
          break;
        }
        ctes.add(cteName);
        i += 1;
        // Optional [NOT] MATERIALIZED
        if (tokens[i]?.kind === "word" && tokens[i].upper === "NOT") {
          i += 1;
        }
        if (tokens[i]?.kind === "word" && tokens[i].upper === "MATERIALIZED") {
          i += 1;
        }
        // Skip CTE body (...)
        if (tokens[i]?.value === "(") {
          let depth = 1;
          i += 1;
          while (i < tokens.length && depth > 0) {
            if (tokens[i].value === "(") depth += 1;
            else if (tokens[i].value === ")") depth -= 1;
            i += 1;
          }
        }
        // Another CTE follows if there's a comma
        if (tokens[i]?.value === ",") {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    i += 1;
  }
  return ctes;
}

/**
 * Validates a single table target starting at tokens[idx].
 * Returns the index immediately after the parsed table reference (not alias).
 */
function checkTableTarget(
  tokens: Token[],
  idx: number,
  cteNames: Set<string>,
): number {
  let i = idx;
  // Skip optional ONLY / LATERAL
  while (
    tokens[i]?.kind === "word" &&
    (tokens[i].upper === "ONLY" || tokens[i].upper === "LATERAL")
  ) {
    i += 1;
  }
  const tok = tokens[i];
  if (!tok) {
    return i;
  }
  // Subquery: FROM (SELECT ...)
  if (tok.value === "(") {
    return i;
  }
  if (!isIdentToken(tok)) {
    return i;
  }
  // Table-valued function call: e.g. unnest(...), json_array_elements(...), generate_series(...)
  if (tokens[i + 1]?.value === "(") {
    return i + 1;
  }

  let schema: string | null = null;
  let table: string;
  if (tokens[i + 1]?.value === "." && isIdentToken(tokens[i + 2])) {
    schema = tok.value.toLowerCase();
    table = tokens[i + 2].value.toLowerCase();
    i += 3;
    // If schema.func(...) e.g. pg_catalog.generate_series(...)
    if (tokens[i]?.value === "(") {
      if (schema !== "public") {
        throw new SqlGuardError(`schema "${schema}" is not permitted`);
      }
      return i;
    }
  } else {
    table = tok.value.toLowerCase();
    i += 1;
  }

  if (schema !== null && schema !== "public") {
    throw new SqlGuardError(`schema "${schema}" is not permitted`);
  }
  if (schema === null && cteNames.has(table)) {
    return i;
  }
  if (!READONLY_TABLES.has(table)) {
    throw new SqlGuardError(`table "${table}" is not permitted`);
  }
  return i;
}

/**
 * Walks FROM and JOIN clauses and verifies every referenced table is either
 * a CTE or in READONLY_TABLES.
 */
function validateTableReferences(tokens: Token[], cteNames: Set<string>): void {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];

    // Check JOIN <table_target>
    if (tok.kind === "word" && tok.upper === "JOIN") {
      checkTableTarget(tokens, i + 1, cteNames);
      i += 1;
      continue;
    }

    // Check FROM <table_target> [, <table_target> ...]
    // Ignore EXTRACT(EPOCH FROM ...) and TRIM(... FROM ...) and SUBSTRING(... FROM ...)
    if (tok.kind === "word" && tok.upper === "FROM") {
      // Check if we're immediately inside EXTRACT(... FROM ...) or similar expression
      // by looking back to the enclosing '('
      if (isExpressionFrom(tokens, i)) {
        i += 1;
        continue;
      }

      let cursor = checkTableTarget(tokens, i + 1, cteNames);
      // Scan for comma-separated tables in the same FROM clause (same paren depth)
      let depth = 0;
      while (cursor < tokens.length) {
        const cur = tokens[cursor];
        if (cur.value === "(") {
          depth += 1;
          cursor += 1;
          continue;
        }
        if (cur.value === ")") {
          if (depth === 0) {
            break;
          }
          depth -= 1;
          cursor += 1;
          continue;
        }
        if (depth === 0) {
          if (
            cur.kind === "word" &&
            (FROM_CLAUSE_TERMINATORS.has(cur.upper) ||
              JOIN_MODIFIERS.has(cur.upper) ||
              cur.upper === "JOIN")
          ) {
            break;
          }
          if (cur.value === ",") {
            cursor = checkTableTarget(tokens, cursor + 1, cteNames);
            continue;
          }
        }
        cursor += 1;
      }
      i += 1;
      continue;
    }

    i += 1;
  }
}

/**
 * Detects `FROM` used inside SQL expression syntax like:
 *   EXTRACT(EPOCH FROM col)
 *   SUBSTRING(col FROM 1 FOR 3)
 *   TRIM(BOTH 'x' FROM col)
 *   OVERLAY(... PLACING ... FROM ...)
 */
function isExpressionFrom(tokens: Token[], fromIdx: number): boolean {
  let depth = 0;
  for (let j = fromIdx - 1; j >= 0; j -= 1) {
    const t = tokens[j];
    if (t.value === ")") {
      depth += 1;
    } else if (t.value === "(") {
      if (depth === 0) {
        const fn = tokens[j - 1];
        if (
          fn?.kind === "word" &&
          (fn.upper === "EXTRACT" ||
            fn.upper === "SUBSTRING" ||
            fn.upper === "TRIM" ||
            fn.upper === "OVERLAY" ||
            fn.upper === "POSITION")
        ) {
          return true;
        }
        return false;
      }
      depth -= 1;
    }
  }
  return false;
}

/**
 * Ensures the query returns at most `maxRows` rows without breaking
 * duplicate column names in normal top-level SELECT queries.
 */
function applyRowLimit(cleaned: string, tokens: Token[], maxRows: number): string {
  // Find top-level (paren depth 0) LIMIT and FETCH tokens
  let depth = 0;
  let limitIdx = -1;
  let hasFetch = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.value === "(") depth += 1;
    else if (t.value === ")") depth -= 1;
    else if (depth === 0 && t.kind === "word") {
      if (t.upper === "LIMIT") {
        limitIdx = i;
      } else if (t.upper === "FETCH") {
        hasFetch = true;
      }
    }
  }

  if (limitIdx !== -1 && !hasFetch) {
    const next = tokens[limitIdx + 1];
    if (next?.kind === "number" && /^\d+$/.test(next.value)) {
      const n = Number(next.value);
      if (n <= maxRows) {
        return cleaned;
      }
      // Replace the numeric limit in-place
      // Re-find token offset against cleaned string (note cleaned was trimmed,
      // so compute leading trim delta)
      return (
        cleaned.slice(0, next.start) +
        String(maxRows) +
        cleaned.slice(next.end)
      );
    }
    // Non-numeric LIMIT (e.g. LIMIT ALL or expression): wrap safely
    return `SELECT * FROM (\n${cleaned}\n) AS _odota_query_result LIMIT ${maxRows}`;
  }

  if (hasFetch) {
    return `SELECT * FROM (\n${cleaned}\n) AS _odota_query_result LIMIT ${maxRows}`;
  }

  return `${cleaned}\nLIMIT ${maxRows}`;
}

/**
 * Validates that `rawSql` is a single read-only SELECT/WITH query referencing
 * only tables permitted to the `readonly` role, and enforces a row limit.
 */
export function validateAndWrapSql(rawSql: string, maxRows: number): string {
  if (typeof rawSql !== "string" || !rawSql.trim()) {
    throw new SqlGuardError("SQL query is empty");
  }
  const safeMaxRows = Math.max(1, Math.floor(maxRows));
  const unfenced = stripMarkdownFences(rawSql);

  // Strip a single trailing semicolon before tokenizing so offsets match cleaned
  const withoutTrailingSemi = unfenced.replace(/;\s*$/, "").trim();
  const { tokens, cleaned } = tokenizeAndClean(withoutTrailingSemi);

  if (tokens.length === 0) {
    throw new SqlGuardError("SQL query is empty");
  }

  // Disallow any remaining semicolons (multi-statement)
  for (const t of tokens) {
    if (t.kind === "punct" && t.value === ";") {
      throw new SqlGuardError("multiple SQL statements are not permitted");
    }
  }

  // Must start with SELECT or WITH
  if (
    tokens[0].kind !== "word" ||
    (tokens[0].upper !== "SELECT" && tokens[0].upper !== "WITH")
  ) {
    throw new SqlGuardError("only SELECT queries are permitted");
  }

  // Reject forbidden keywords, locking clauses, and dangerous functions/schemas
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === "word" && FORBIDDEN_KEYWORDS.has(t.upper)) {
      throw new SqlGuardError(`keyword "${t.upper}" is not permitted`);
    }
    if (
      (t.kind === "word" || t.kind === "quoted_ident") &&
      FORBIDDEN_IDENTIFIERS.has(t.value.toLowerCase())
    ) {
      throw new SqlGuardError(`identifier "${t.value}" is not permitted`);
    }
    // Reject FOR UPDATE / FOR SHARE / FOR NO KEY UPDATE / FOR KEY SHARE
    if (t.kind === "word" && t.upper === "FOR") {
      const next = tokens[i + 1];
      if (
        next?.kind === "word" &&
        (next.upper === "UPDATE" ||
          next.upper === "SHARE" ||
          next.upper === "NO" ||
          next.upper === "KEY")
      ) {
        throw new SqlGuardError("row locking clauses are not permitted");
      }
    }
  }

  const cteNames = extractCteNames(tokens);
  validateTableReferences(tokens, cteNames);

  // Re-tokenize `cleaned` so token start/end offsets match `cleaned` exactly
  const finalTokens = tokenizeAndClean(cleaned).tokens;
  return applyRowLimit(cleaned, finalTokens, safeMaxRows);
}
