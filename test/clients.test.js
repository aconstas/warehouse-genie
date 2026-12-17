/* Databricks and LM Studio clients against local stub servers: polling, chunks,
   truncation, timeouts, cancellation. */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const databricks = require("../lib/databricks");
const lmstudio = require("../lib/lmstudio");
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

/* --------------------------------------------------------------- LM Studio */

const lmCfg = (url, extra = {}) => ({ lmStudioUrl: url, chatModel: "m", embeddingModel: "e", ...extra });

/** Write Server-Sent Events the way /v1/chat/completions streams. */
function sse(res, events, { end = true } = {}) {
  res.setHeader("Content-Type", "text/event-stream");
  for (const e of events) res.write(`data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`);
  if (end) res.end();
}
const delta = (d) => ({ model: "m", choices: [{ index: 0, delta: d }] });

test("lmstudio: streams content, reports usage, and sends the model", async () => {
  const s = await stub((req, body, res) => sse(res, [
    delta({ role: "assistant", content: "" }),
    delta({ content: "SEL" }),
    delta({ content: "ECT 1" }),
    { model: "m", choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } },
    "[DONE]"
  ]));
  try {
    const tokens = [];
    let stats;
    const text = await lmstudio.chatStream(lmCfg(s.url), [{ role: "user", content: "q" }], { onStats: (x) => { stats = x; } }, (t) => tokens.push(t));
    assert.equal(text, "SELECT 1");
    assert.deepEqual(tokens, ["SEL", "ECT 1"]);
    assert.equal(s.log[0].url, "/v1/chat/completions");
    assert.equal(s.log[0].body.model, "m");
    assert.equal(s.log[0].body.stream, true);
    assert.deepEqual(s.log[0].body.stream_options, { include_usage: true });
    assert.equal(stats.promptTokens, 120);
    assert.equal(stats.genTokens, 7);
    assert.equal(stats.model, "m");
    assert.ok(stats.totalMs >= 0 && stats.genMs >= 0 && stats.firstTokenMs >= 0);
  } finally { await s.close(); }
});

test("lmstudio: an empty chat model lets LM Studio use what it has loaded", async () => {
  const s = await stub((req, body, res) => sse(res, [delta({ content: "ok" }), "[DONE]"]));
  try {
    await lmstudio.chatStream(lmCfg(s.url, { chatModel: "" }), [{ role: "user", content: "q" }]);
    assert.equal("model" in s.log[0].body, false);
  } finally { await s.close(); }
});

test("lmstudio: reasoning is never shown or returned", async () => {
  const s = await stub((req, body, res) => sse(res, [
    delta({ reasoning_content: "let me think" }),
    delta({ content: "<thi" }), delta({ content: "nk>hidden" }), delta({ content: " still</think>" }),
    delta({ content: "```sql\nSELECT 1\n```" }),
    "[DONE]"
  ]));
  try {
    const tokens = [];
    let stats;
    const text = await lmstudio.chatStream(lmCfg(s.url), [{ role: "user", content: "q" }], { onStats: (x) => { stats = x; } }, (t) => tokens.push(t));
    assert.equal(text, "```sql\nSELECT 1\n```");
    assert.equal(tokens.join(""), "```sql\nSELECT 1\n```");
    assert.equal(stats.genTokens, 5, "without usage, streamed chunks stand in for tokens");
  } finally { await s.close(); }
});

test("lmstudio: a closing tag from a template-opened think block ends the reasoning", () => {
  assert.equal(lmstudio.finalText("weighing options…</think>\n\nSELECT 1"), "SELECT 1");
  assert.equal(lmstudio.visibleText("ok <think>abc"), "ok ");
  assert.equal(lmstudio.visibleText("ok <thi"), "ok ");
  assert.equal(lmstudio.visibleText("<think>\n\n</think>\n\nSELECT"), "SELECT");
});

test("lmstudio: Qwen3 is asked not to think; other models are left alone", async () => {
  const s = await stub((req, body, res) => sse(res, [delta({ content: "ok" }), "[DONE]"]));
  try {
    const messages = [{ role: "system", content: "sys" }, { role: "user", content: "q" }];
    await lmstudio.chatStream(lmCfg(s.url, { chatModel: "qwen/qwen3-14b" }), messages);
    await lmstudio.chatStream(lmCfg(s.url, { chatModel: "qwen3-4b-thinking-2507" }), messages);
    await lmstudio.chatStream(lmCfg(s.url, { chatModel: "llama-3.1-8b-instruct" }), messages);
    assert.equal(s.log[0].body.messages[1].content, "q\n/no_think");
    assert.equal(s.log[0].body.messages[0].content, "sys");
    assert.equal(s.log[1].body.messages[1].content, "q");
    assert.equal(s.log[2].body.messages[1].content, "q");
    assert.equal(messages[1].content, "q", "the caller's messages are not changed");
  } finally { await s.close(); }
});

test("lmstudio: gives up when the model goes silent", async () => {
  const s = await stub((req, body, res) => sse(res, [delta({ content: "SEL" })], { end: false }));
  try {
    await assert.rejects(
      lmstudio.chatStream(lmCfg(s.url, { llmTimeoutSec: 0.3 }), [{ role: "user", content: "q" }]),
      (e) => e.code === "TIMEOUT" && /LM Studio sent nothing for 0\.3s/.test(e.message)
    );
  } finally { await s.close(); }
});

test("lmstudio: aborting stops the stream with the abort reason", async () => {
  const abort = new AbortController();
  const s = await stub(() => { /* never answers */ });
  try {
    setTimeout(() => abort.abort(new CancelledError("Client disconnected")), 50);
    await assert.rejects(
      lmstudio.chatStream(lmCfg(s.url), [{ role: "user", content: "q" }], { signal: abort.signal }),
      (e) => e.code === "CANCELLED"
    );
  } finally { await s.close(); }
});

test("lmstudio: an unreachable server gets a helpful message", async () => {
  await assert.rejects(
    lmstudio.chatStream(lmCfg("http://127.0.0.1:9"), [{ role: "user", content: "q" }]),
    /Could not reach LM Studio at http:\/\/127\.0\.0\.1:9.*lms server start/
  );
  const h = await lmstudio.health(lmCfg("http://127.0.0.1:9"));
  assert.equal(h.ok, false);
  assert.match(h.detail, /not reachable/);
});

test("lmstudio: an error event mid-stream fails the call", async () => {
  const s = await stub((req, body, res) => sse(res, [delta({ content: "SEL" }), { error: { message: "model crashed" } }]));
  try {
    await assert.rejects(lmstudio.chatStream(lmCfg(s.url), [{ role: "user", content: "q" }]), /LM Studio error: model crashed/);
  } finally { await s.close(); }
});

test("lmstudio: a prompt over the loaded context reports and remembers the real length", async () => {
  const message = "Trying to keep the first 5324 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough.";
  const s = await stub((req, body, res) => {
    if (req.url.endsWith("/models")) { res.statusCode = 404; return res.end("{}"); } // a list that says nothing
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: message }));
  });
  try {
    const cfg = lmCfg(s.url, { chatModel: "overflowing-model" });
    await assert.rejects(
      lmstudio.chatStream(cfg, [{ role: "user", content: "q" }]),
      (e) => /^LM Studio error 400: Trying to keep/.test(e.message) && e.contextLength === 4096
    );
    const resolved = await lmstudio.resolveChatModel(cfg);
    assert.deepEqual(resolved, { model: "overflowing-model", contextLength: 4096 });
  } finally { await s.close(); }
});

test("lmstudio: embeddings come back in input order", async () => {
  const s = await stub((req, body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }));
  });
  try {
    const vectors = await lmstudio.embed(lmCfg(s.url), ["a", "b"]);
    assert.deepEqual(vectors, [[1, 0], [0, 1]]);
    assert.equal(s.log[0].url, "/v1/embeddings");
    assert.deepEqual(s.log[0].body, { model: "e", input: ["a", "b"] });
  } finally { await s.close(); }
});

/** A stub LM Studio whose model list endpoints answer from `lists`. */
async function modelServer(lists) {
  return stub((req, body, res) => {
    const list = lists[req.url];
    res.setHeader("Content-Type", "application/json");
    if (!list) { res.statusCode = 404; return res.end(JSON.stringify({ error: "Unexpected endpoint" })); }
    res.end(JSON.stringify(list));
  });
}

test("lmstudio: reads the loaded context length from the newest model API", async () => {
  const s = await modelServer({
    "/api/v1/models": { models: [
      { type: "llm", key: "qwen/qwen3-8b", max_context_length: 40960, loaded_instances: [{ id: "qwen/qwen3-8b", config: { context_length: 16384 } }] },
      { type: "llm", key: "google/gemma-3-12b", max_context_length: 131072, loaded_instances: [] },
      { type: "embedding", key: "text-embedding-nomic-embed-text-v1.5", loaded_instances: [] }
    ] }
  });
  try {
    const models = await lmstudio.listModels(lmCfg(s.url));
    assert.deepEqual(models.map((m) => [m.id, m.type, m.loaded, m.contextLength]), [
      ["google/gemma-3-12b", "llm", false, null],
      ["qwen/qwen3-8b", "llm", true, 16384],
      ["text-embedding-nomic-embed-text-v1.5", "embeddings", false, null]
    ]);
    // Auto picks the loaded model; a configured id matches with or without its publisher.
    assert.deepEqual(await lmstudio.resolveChatModel(lmCfg(s.url, { chatModel: "" })), { model: "qwen/qwen3-8b", contextLength: 16384 });
    assert.deepEqual(await lmstudio.resolveChatModel(lmCfg(s.url, { chatModel: "qwen3-8b" })), { model: "qwen/qwen3-8b", contextLength: 16384 });
    assert.deepEqual(await lmstudio.resolveChatModel(lmCfg(s.url, { chatModel: "google/gemma-3-12b" })), { model: "google/gemma-3-12b", contextLength: null });

    const h = await lmstudio.health(lmCfg(s.url, { chatModel: "", embeddingModel: "text-embedding-nomic-embed-text-v1.5" }));
    assert.equal(h.ok, true);
    assert.equal(h.detail, "qwen/qwen3-8b · 16,384 ctx");
    assert.equal(h.contextLength, 16384);
    assert.equal(h.embeddingModelReady, true);
  } finally { await s.close(); }
});

test("lmstudio: falls back to the older model APIs", async () => {
  const s = await modelServer({
    "/api/v0/models": { object: "list", data: [
      { id: "qwen3-8b", type: "llm", state: "loaded", max_context_length: 40960, loaded_context_length: 4096 },
      { id: "text-embedding-nomic-embed-text-v1.5", type: "embeddings", state: "not-loaded" }
    ] }
  });
  const t = await modelServer({ "/v1/models": { object: "list", data: [{ id: "qwen3-8b" }, { id: "text-embedding-nomic-embed-text-v1.5" }] } });
  try {
    const h = await lmstudio.health(lmCfg(s.url, { chatModel: "" }));
    assert.equal(h.detail, "qwen3-8b · 4,096 ctx — small, reload with more");
    assert.deepEqual(s.log.map((r) => r.url), ["/api/v1/models", "/api/v0/models"]);

    // The OpenAI-style list has ids only: types are guessed, loaded state unknown.
    const models = await lmstudio.listModels(lmCfg(t.url));
    assert.deepEqual(models.map((m) => [m.id, m.type, m.loaded]), [["qwen3-8b", "llm", null], ["text-embedding-nomic-embed-text-v1.5", "embeddings", null]]);
    assert.deepEqual(await lmstudio.resolveChatModel(lmCfg(t.url, { chatModel: "" })), { model: "", contextLength: null });
  } finally { await s.close(); await t.close(); }
});

test("lmstudio: says so when no model is loaded, or the chosen one isn't downloaded", async () => {
  const s = await modelServer({
    "/api/v0/models": { data: [{ id: "qwen3-8b", type: "llm", state: "not-loaded", max_context_length: 40960 }] }
  });
  try {
    await assert.rejects(lmstudio.resolveChatModel(lmCfg(s.url, { chatModel: "" })), /No model is loaded in LM Studio/);
    const auto = await lmstudio.health(lmCfg(s.url, { chatModel: "" }));
    assert.equal(auto.ok, false);
    assert.match(auto.detail, /No model loaded/);
    const missing = await lmstudio.health(lmCfg(s.url, { chatModel: "llama-3.1-8b" }));
    assert.equal(missing.ok, false);
    assert.match(missing.detail, /llama-3\.1-8b not downloaded/);
    const unloaded = await lmstudio.health(lmCfg(s.url, { chatModel: "qwen3-8b" }));
    assert.equal(unloaded.ok, true);
    assert.equal(unloaded.detail, "qwen3-8b (not loaded yet)");
    assert.equal(unloaded.embeddingModelReady, false);
  } finally { await s.close(); }
});
