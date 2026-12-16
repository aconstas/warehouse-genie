/**
 * Databricks SQL Statement Execution API client.
 * Docs: POST /api/2.0/sql/statements, GET …/{id}, GET …/{id}/result/chunks/{n},
 *       POST …/{id}/cancel
 *
 * Statements are submitted asynchronously (wait_timeout 0s) and polled, so we
 * always hold the statement id and can cancel it — on our own timeout, or when
 * the user leaves mid-turn. A blocking submit would leave a query nobody can
 * cancel running on the warehouse whenever the HTTP call is dropped.
 */

const { CancelledError, fetchText, sleep } = require("./http");

const TERMINAL = new Set(["SUCCEEDED", "FAILED", "CANCELED", "CLOSED"]);
const DEFAULT_QUERY_TIMEOUT_SEC = 180;    // includes a cold warehouse starting up
const REQUEST_TIMEOUT_MS = 30_000;        // any single API call
const CANCEL_TIMEOUT_MS = 10_000;
const FIRST_POLL_MS = 250;                // fast queries return in well under a second
const MAX_POLL_MS = 2_000;
const DEFAULT_ROW_LIMIT = 1000;

function headers(cfg) {
  return {
    Authorization: `Bearer ${cfg.databricksToken}`,
    "Content-Type": "application/json"
  };
}

function assertConfigured(cfg) {
  if (!cfg.databricksHost || !cfg.databricksToken || !cfg.warehouseId) {
    const missing = [
      !cfg.databricksHost && "workspace host",
      !cfg.databricksToken && "access token",
      !cfg.warehouseId && "warehouse id"
    ].filter(Boolean).join(", ");
    const err = new Error(`Databricks connection not configured (missing: ${missing}). Open Settings to add them.`);
    err.code = "NOT_CONFIGURED";
    throw err;
  }
}

const baseUrl = (cfg) => cfg.databricksHost.replace(/\/+$/, "");

/** One API call → parsed JSON, or a thrown Error carrying the HTTP status. */
async function call(cfg, method, path, { body, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const res = await fetchText(`${baseUrl(cfg)}${path}`, {
    method,
    headers: headers(cfg),
    body: body ? JSON.stringify(body) : undefined
  }, { timeoutMs, signal, timeoutMessage: `Databricks API call timed out after ${Math.round(timeoutMs / 1000)}s` });
  if (!res.ok) {
    const err = new Error(`Databricks API ${res.status}: ${res.text.slice(0, 500) || "(no body)"}`);
    err.status = res.status;
    throw err;
  }
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error(`Databricks returned a non-JSON response: ${res.text.slice(0, 200)}`);
  }
}

/** GETs are idempotent, so ride out a rate limit or a network blip rather than
 *  abandoning a query that is still running fine on the warehouse. */
async function getWithRetry(cfg, path, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call(cfg, "GET", path, { signal });
    } catch (e) {
      const transient = e.status === 429 || e.status >= 500 || (!e.status && !e.code);
      if (!transient || signal?.aborted || attempt >= 2) throw e;
      await sleep(500 * 2 ** attempt, signal);
    }
  }
}

/** Best effort: ask the warehouse to stop a statement. Never throws, and
 *  deliberately ignores the turn's abort signal — that's usually why we're here. */
async function cancelStatement(cfg, statementId) {
  try {
    await call(cfg, "POST", `/api/2.0/sql/statements/${statementId}/cancel`, { timeoutMs: CANCEL_TIMEOUT_MS });
    return true;
  } catch (e) {
    console.warn(`[databricks] could not cancel statement ${statementId}: ${e.message}`);
    return false;
  }
}

/**
 * Execute a SQL statement. Resolves to:
 *   { ok: true, columns: [{name,type}], rows: [[...]], rowCount, truncated, statementId }
 *   { ok: false, error, fatal }
 * `fatal` marks failures the model can't fix by rewriting the SQL (HTTP/auth
 * errors, timeouts, a cancelled statement) so the agent doesn't burn a retry
 * on them. SQL errors (state FAILED) are not fatal.
 *
 * Throws only when `signal` aborts (after cancelling the statement) or when the
 * connection isn't configured.
 */
async function executeStatement(cfg, sql, { rowLimit, signal = null } = {}) {
  assertConfigured(cfg);
  const limit = rowLimit || cfg.rowLimit || DEFAULT_ROW_LIMIT;
  const timeoutSec = cfg.queryTimeoutSec || DEFAULT_QUERY_TIMEOUT_SEC;
  const started = Date.now();
  let statementId = null;

  try {
    let payload = await call(cfg, "POST", "/api/2.0/sql/statements/", {
      signal,
      body: {
        statement: sql,
        warehouse_id: cfg.warehouseId,
        wait_timeout: "0s",            // return the id immediately; we poll
        row_limit: limit,
        format: "JSON_ARRAY",
        disposition: "INLINE"
      }
    });
    statementId = payload.statement_id;

    let delay = FIRST_POLL_MS;
    while (!TERMINAL.has(payload.status?.state)) {
      if (Date.now() - started > timeoutSec * 1000) {
        const cancelled = await cancelStatement(cfg, statementId);
        return {
          ok: false,
          fatal: true,
          error: `Query timed out after ${timeoutSec}s${cancelled ? " and was cancelled" : ""}. ` +
            `If the warehouse was starting up, try again in a minute; otherwise raise "Query timeout" in Settings.`
        };
      }
      await sleep(delay, signal);
      delay = Math.min(Math.round(delay * 1.6), MAX_POLL_MS);
      payload = await getWithRetry(cfg, `/api/2.0/sql/statements/${statementId}`, signal);
    }

    const state = payload.status.state;
    if (state === "FAILED") {
      return { ok: false, fatal: false, error: payload.status?.error?.message || "Statement FAILED" };
    }
    if (state !== "SUCCEEDED") {
      return { ok: false, fatal: true, error: `Statement ${state}${payload.status?.error?.message ? `: ${payload.status.error.message}` : ""}` };
    }

    const columns = (payload.manifest?.schema?.columns || []).map((c) => ({
      name: c.name,
      type: c.type_text || c.type_name || ""
    }));

    // INLINE results can arrive in several chunks; read them all up to the limit.
    const rows = [...(payload.result?.data_array || [])];
    let next = payload.result?.next_chunk_index;
    while (next !== undefined && next !== null && rows.length < limit) {
      const chunk = await getWithRetry(cfg, `/api/2.0/sql/statements/${statementId}/result/chunks/${next}`, signal);
      rows.push(...(chunk.data_array || []));
      next = chunk.next_chunk_index;
    }

    const totalRows = payload.manifest?.total_row_count ?? rows.length;
    return {
      ok: true,
      statementId,
      columns,
      rows: rows.slice(0, limit),
      rowCount: Math.min(rows.length, limit),
      // manifest.truncated is set when row_limit (or the byte limit) cut the result
      truncated: Boolean(payload.manifest?.truncated) || totalRows > Math.min(rows.length, limit)
    };
  } catch (e) {
    if (signal?.aborted) {
      if (statementId) await cancelStatement(cfg, statementId);
      throw e instanceof Error && e.code === "CANCELLED" ? e : new CancelledError("Query cancelled");
    }
    // Transport, HTTP and timeout failures: report them, don't ask the model to fix SQL.
    if (statementId) await cancelStatement(cfg, statementId);
    return { ok: false, fatal: true, error: e.message };
  }
}

const METADATA_ROW_LIMIT = 20_000;

/**
 * Pull table + column metadata for a catalog.schema via information_schema.
 * Returns [{ full_name, description, columns: [{name, type, comment}] }]
 */
async function fetchSchemaMetadata(cfg, catalog, schema, tableFilter) {
  const cat = quoteIdent(catalog);
  const filterClause = tableFilter && tableFilter.length
    ? `AND c.table_name IN (${tableFilter.map(sqlString).join(", ")})`
    : "";

  const sql = `
    SELECT
      c.table_name,
      c.column_name,
      c.full_data_type,
      c.comment AS column_comment,
      t.comment AS table_comment,
      c.ordinal_position
    FROM ${cat}.information_schema.columns c
    JOIN ${cat}.information_schema.tables t
      ON t.table_catalog = c.table_catalog
     AND t.table_schema  = c.table_schema
     AND t.table_name    = c.table_name
    WHERE c.table_schema = ${sqlString(schema)}
      ${filterClause}
    ORDER BY c.table_name, c.ordinal_position
  `;

  const result = await executeStatement(cfg, sql, { rowLimit: METADATA_ROW_LIMIT });
  if (!result.ok) throw new Error(result.error);
  // A cut-off result would silently drop the last tables' columns.
  if (result.truncated) {
    throw new Error(`${catalog}.${schema} has more than ${METADATA_ROW_LIMIT.toLocaleString()} columns in total. Sync it a few tables at a time using the Tables field.`);
  }

  const byTable = new Map();
  for (const [tableName, columnName, dataType, colComment, tblComment] of result.rows) {
    const fullName = `${catalog}.${schema}.${tableName}`;
    if (!byTable.has(fullName)) {
      byTable.set(fullName, {
        full_name: fullName,
        description: tblComment || "",
        columns: []
      });
    }
    byTable.get(fullName).columns.push({
      name: columnName,
      type: dataType || "",
      comment: colComment || ""
    });
  }
  return [...byTable.values()];
}

/** Lightweight connectivity check: fetch the configured warehouse. */
async function health(cfg) {
  try {
    assertConfigured(cfg);
    const wh = await call(cfg, "GET", `/api/2.0/sql/warehouses/${cfg.warehouseId}`, { timeoutMs: 10_000 });
    return { ok: true, detail: `${wh.name} (${wh.state})` };
  } catch (e) {
    return { ok: false, detail: e.status ? `HTTP ${e.status}` : e.message };
  }
}

function quoteIdent(name) {
  return "`" + String(name).replace(/`/g, "``") + "`";
}
function sqlString(value) {
  return "'" + String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

module.exports = { executeStatement, cancelStatement, fetchSchemaMetadata, health };
