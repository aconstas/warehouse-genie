/* Databricks and Ollama clients against local stub servers: polling, chunks,
   truncation, timeouts, cancellation. */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const databricks = require("../lib/databricks");
const ollama = require("../lib/ollama");
const { CancelledError } = require("../lib/http");

/** Start a stub server; `handler(req, body, res)` answers each request. */
async function stub(handler) {
  const log = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      log.push({ method: req.method, url: req.url, body });
      handler(req, body, res, log);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, log,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); }
  };
}

const json = (res, status, obj) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); };
const dbCfg = (url, extra = {}) => ({ databricksHost: url, databricksToken: "t", warehouseId: "wh", rowLimit: 1000, ...extra });

/* ------------------------------------------------------------- databricks */

test("databricks: submits asynchronously, polls, and reads every chunk", async () => {
  let polls = 0;
  const s = await stub((req, body, res) => {
    if (req.method === "POST" && req.url === "/api/2.0/sql/statements/") {
      return json(res, 200, { statement_id: "st1", status: { state: "PENDING" } });
    }
    if (req.url === "/api/2.0/sql/statements/st1") {
      polls += 1;
      if (polls < 2) return json(res, 200, { statement_id: "st1", status: { state: "RUNNING" } });
      return json(res, 200, {
        statement_id: "st1", status: { state: "SUCCEEDED" },
        manifest: { schema: { columns: [{ name: "n", type_text: "INT" }] }, total_row_count: 3, truncated: false },
        result: { data_array: [["1"], ["2"]], next_chunk_index: 1 }
      });
    }
    if (req.url === "/api/2.0/sql/statements/st1/result/chunks/1") return json(res, 200, { data_array: [["3"]] });
    json(res, 404, {});
  });
  try {
    const r = await databricks.executeStatement(dbCfg(s.url, { rowLimit: 250 }), "SELECT n");
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows, [["1"], ["2"], ["3"]]);
    assert.equal(r.rowCount, 3);
    assert.equal(r.truncated, false);
    const submit = s.log[0].body;
    assert.equal(submit.wait_timeout, "0s");
    assert.equal(submit.row_limit, 250);
  } finally { await s.close(); }
});

test("databricks: reports truncation from the manifest", async () => {
  const s = await stub((req, body, res) => json(res, 200, {
    statement_id: "st1", status: { state: "SUCCEEDED" },
    manifest: { schema: { columns: [{ name: "n", type_text: "INT" }] }, total_row_count: 2, truncated: true },
    result: { data_array: [["1"], ["2"]] }
  }));
  try {
    const r = await databricks.executeStatement(dbCfg(s.url, { rowLimit: 2 }), "SELECT n");
    assert.equal(r.truncated, true);
  } finally { await s.close(); }
});

test("databricks: a SQL error is returned as fixable, not fatal", async () => {
  const s = await stub((req, body, res) => json(res, 200, {
    statement_id: "st1", status: { state: "FAILED", error: { message: "[UNRESOLVED_COLUMN] spendd" } }
  }));
  try {
    const r = await databricks.executeStatement(dbCfg(s.url), "SELECT spendd");
    assert.deepEqual(r, { ok: false, fatal: false, error: "[UNRESOLVED_COLUMN] spendd" });
  } finally { await s.close(); }
});

test("databricks: an HTTP error is fatal", async () => {
  const s = await stub((req, body, res) => json(res, 403, { message: "Invalid access token" }));
  try {
    const r = await databricks.executeStatement(dbCfg(s.url), "SELECT 1");
    assert.equal(r.ok, false);
    assert.equal(r.fatal, true);
    assert.match(r.error, /403/);
  } finally { await s.close(); }
});

test("databricks: a query past the timeout is cancelled on the warehouse", async () => {
  const s = await stub((req, body, res) => {
    if (req.url.endsWith("/cancel")) return json(res, 200, {});
    json(res, 200, { statement_id: "st9", status: { state: "RUNNING" } });
  });
  try {
    const r = await databricks.executeStatement(dbCfg(s.url, { queryTimeoutSec: 0.3 }), "SELECT slow()");
    assert.equal(r.ok, false);
    assert.equal(r.fatal, true);
    assert.match(r.error, /timed out after 0\.3s and was cancelled/);
    assert.ok(s.log.some((l) => l.method === "POST" && l.url === "/api/2.0/sql/statements/st9/cancel"));
  } finally { await s.close(); }
});

test("databricks: aborting the turn cancels the running statement", async () => {
  const abort = new AbortController();
  const s = await stub((req, body, res) => {
    if (req.url.endsWith("/cancel")) return json(res, 200, {});
    json(res, 200, { statement_id: "st7", status: { state: "RUNNING" } });
  });
  try {
    setTimeout(() => abort.abort(new CancelledError("Client disconnected")), 100);
    await assert.rejects(
      databricks.executeStatement(dbCfg(s.url), "SELECT slow()", { signal: abort.signal }),
      (e) => e.code === "CANCELLED"
    );
    assert.ok(s.log.some((l) => l.url === "/api/2.0/sql/statements/st7/cancel"));
  } finally { await s.close(); }
});

test("databricks: a transient error while polling is retried", async () => {
  let polls = 0;
  const s = await stub((req, body, res) => {
    if (req.method === "POST") return json(res, 200, { statement_id: "st2", status: { state: "PENDING" } });
    polls += 1;
    if (polls === 1) return json(res, 503, { message: "temporarily unavailable" });
    json(res, 200, {
      statement_id: "st2", status: { state: "SUCCEEDED" },
      manifest: { schema: { columns: [{ name: "n", type_text: "INT" }] }, total_row_count: 1 },
      result: { data_array: [["1"]] }
    });
  });
  try {
    const r = await databricks.executeStatement(dbCfg(s.url), "SELECT 1");
    assert.equal(r.ok, true);
    assert.equal(polls, 2);
  } finally { await s.close(); }
});

test("databricks: metadata sync refuses a cut-off result and escapes names", async () => {
  const s = await stub((req, body, res) => json(res, 200, {
    statement_id: "st3", status: { state: "SUCCEEDED" },
    manifest: { schema: { columns: [] }, total_row_count: 20000, truncated: true },
    result: { data_array: [["t", "c", "INT", null, null, 1]] }
  }));
  try {
    await assert.rejects(
      databricks.fetchSchemaMetadata(dbCfg(s.url), "main", "o'brien\\x"),
      /more than 20,000 columns/
    );
    // Spark reads backslash escapes inside literals, so ' and \ are both escaped
    assert.match(s.log[0].body.statement, /table_schema = 'o\\'brien\\\\x'/);
  } finally { await s.close(); }
});

/* ----------------------------------------------------------------- ollama */

const olCfg = (url, extra = {}) => ({ ollamaUrl: url, ollamaModel: "m", embeddingModel: "e", ...extra });

test("ollama: streams tokens and sends the configured context window", async () => {
  const s = await stub((req, body, res) => {
    res.setHeader("Content-Type", "application/x-ndjson");
    res.write(JSON.stringify({ message: { content: "SEL" } }) + "\n");
    res.end(JSON.stringify({ message: { content: "ECT 1" }, done: true, eval_count: 2 }) + "\n");
  });
  try {
    const tokens = [];
    const text = await ollama.chatStream(olCfg(s.url, { numCtx: 16384 }), [{ role: "user", content: "q" }], {}, (t) => tokens.push(t));
    assert.equal(text, "SELECT 1");
    assert.deepEqual(tokens, ["SEL", "ECT 1"]);
    assert.equal(s.log[0].body.options.num_ctx, 16384);
  } finally { await s.close(); }
});

test("ollama: gives up when the model goes silent", async () => {
  const s = await stub((req, body, res) => {
    res.setHeader("Content-Type", "application/x-ndjson");
    res.write(JSON.stringify({ message: { content: "SEL" } }) + "\n"); // then nothing
  });
  try {
    await assert.rejects(
      ollama.chatStream(olCfg(s.url, { llmTimeoutSec: 0.3 }), [{ role: "user", content: "q" }]),
      (e) => e.code === "TIMEOUT" && /sent nothing for 0\.3s/.test(e.message)
    );
  } finally { await s.close(); }
});

test("ollama: aborting stops the stream with the abort reason", async () => {
  const abort = new AbortController();
  const s = await stub(() => { /* never answers */ });
  try {
    setTimeout(() => abort.abort(new CancelledError("Client disconnected")), 50);
    await assert.rejects(
      ollama.chatStream(olCfg(s.url), [{ role: "user", content: "q" }], { signal: abort.signal }),
      (e) => e.code === "CANCELLED"
    );
  } finally { await s.close(); }
});

test("ollama: an unreachable server gets a helpful message", async () => {
  await assert.rejects(
    ollama.chatStream(olCfg("http://127.0.0.1:9"), [{ role: "user", content: "q" }]),
    /Could not reach Ollama/
  );
  const h = await ollama.health(olCfg("http://127.0.0.1:9"));
  assert.equal(h.ok, false);
});
