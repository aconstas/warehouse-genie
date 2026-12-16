const test = require("node:test");
const assert = require("node:assert/strict");

const { runTurn, summaryPrompt } = require("../lib/agent");
const { CancelledError } = require("../lib/http");

const CFG = { retrievalMode: "lexical", maxRetries: 2, numCtx: 8192, rowLimit: 1000, ollamaModel: "fake" };

function table(full_name, columns = ["id"], description = "") {
  return { full_name, description, synonyms: [], columns: columns.map((name) => ({ name, type: "STRING", comment: "" })) };
}
const PACK = {
  name: "t", instructions: "", relationships: [], examples: [],
  tables: [table("c.s.fact_spend", ["platform", "spend", "day"], "daily spend")]
};

/** Scripted model: each call returns the next reply and reports stats. */
function fakeModel(replies, { promptTokens = 500 } = {}) {
  const calls = [];
  const chatStream = async (cfg, messages, opts, onToken) => {
    calls.push(messages.map((m) => ({ ...m })));
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (onToken) onToken(reply);
    opts.onStats?.({ model: "fake", prompt_eval_count: promptTokens, eval_count: 20, eval_duration: 1e9, total_duration: 2e9, load_duration: 0 });
    return reply;
  };
  return { chatStream, calls };
}

function fakeWarehouse(results) {
  const calls = [];
  const executeStatement = async (cfg, sql, opts) => {
    calls.push(sql);
    const r = results.shift();
    return typeof r === "function" ? r(opts) : r;
  };
  return { executeStatement, calls };
}

const OK = { ok: true, columns: [{ name: "spend", type: "DOUBLE" }], rows: [["10"]], rowCount: 1, truncated: false };
const SQL = "```sql\nSELECT SUM(spend) FROM c.s.fact_spend\n```";

test("runTurn: success runs the SQL and summarizes", async () => {
  const model = fakeModel([SQL, "Spend was 10."]);
  const wh = fakeWarehouse([OK]);
  const turn = await runTurn({ cfg: CFG, pack: PACK, question: "total spend", deps: { ...model, ...wh } });
  assert.equal(turn.kind, "sql");
  assert.equal(turn.summary, "Spend was 10.");
  assert.equal(turn.stats.llmCalls, 2);
  assert.deepEqual(turn.meta.tablesUsed, ["c.s.fact_spend"]);
  assert.equal(turn.meta.contextFull, false);
  assert.ok(turn.meta.budget.promptTokens > 0);
});

test("runTurn: a SQL error is fed back for a fix", async () => {
  const model = fakeModel([SQL, "```sql\nSELECT 1\n```", "ok"]);
  const wh = fakeWarehouse([{ ok: false, fatal: false, error: "[UNRESOLVED_COLUMN] spendd" }, OK]);
  const turn = await runTurn({ cfg: CFG, pack: PACK, question: "total spend", deps: { ...model, ...wh } });
  assert.deepEqual(turn.attempts.map((a) => a.status), ["failed", "succeeded"]);
  const repair = model.calls[1].at(-1).content;
  assert.match(repair, /UNRESOLVED_COLUMN/);
  assert.equal(turn.stats.llmCalls, 3);
});

test("runTurn: a fatal failure (timeout, auth) is not retried", async () => {
  const model = fakeModel([SQL]);
  const wh = fakeWarehouse([{ ok: false, fatal: true, error: "Query timed out after 180s and was cancelled." }]);
  const turn = await runTurn({ cfg: CFG, pack: PACK, question: "total spend", deps: { ...model, ...wh } });
  assert.equal(model.calls.length, 1, "no repair round for a fatal error");
  assert.equal(turn.attempts.length, 1);
  assert.equal(turn.attempts[0].fatal, true);
  assert.equal(turn.result, null);
});

test("runTurn: a prose reply during repair still reports stats", async () => {
  const model = fakeModel([SQL, "I need to know which platform you mean."]);
  const wh = fakeWarehouse([{ ok: false, fatal: false, error: "boom" }]);
  const turn = await runTurn({ cfg: CFG, pack: PACK, question: "total spend", deps: { ...model, ...wh } });
  assert.equal(turn.kind, "text");
  assert.equal(turn.stats.llmCalls, 2);
  assert.ok(turn.meta);
});

test("runTurn: a blocked statement explains why", async () => {
  const model = fakeModel(["```sql\nWITH c AS (SELECT '\\'' AS a) DELETE FROM c.s.fact_spend WHERE '1' = '1'\n```"]);
  const wh = fakeWarehouse([]);
  const turn = await runTurn({ cfg: CFG, pack: PACK, question: "clean up", deps: { ...model, ...wh } });
  assert.equal(wh.calls.length, 0, "nothing reaches the warehouse");
  assert.equal(turn.attempts[0].status, "blocked");
  assert.match(turn.text, /contains DELETE/);
});

test("runTurn: a follow-up keeps the previous answer's table and replays history", async () => {
  const tables = [];
  for (let i = 0; i < 12; i++) tables.push(table(`c.s.monthly_${i}`, ["month"], "breakdown by month"));
  tables.push(table("c.s.fact_spend", ["platform", "spend", "day"], "daily spend"));
  const pack = { ...PACK, tables };
  const model = fakeModel([SQL, "ok"]);
  const wh = fakeWarehouse([OK]);
  const history = [{ question: "total spend by platform", sql: "SELECT platform, SUM(spend) FROM c.s.fact_spend GROUP BY 1" }];
  const turn = await runTurn({ cfg: { ...CFG, maxTables: 3 }, pack, question: "now break that out by month", history, deps: { ...model, ...wh } });
  assert.deepEqual(turn.meta.pinnedTables, ["c.s.fact_spend"]);
  const system = model.calls[0][0].content;
  assert.match(system, /TABLE c\.s\.fact_spend/);
  assert.equal(model.calls[0][1].content, "total spend by platform");
});

test("runTurn: flags a prompt that filled the context window", async () => {
  const model = fakeModel([SQL, "ok"], { promptTokens: 8000 });
  const wh = fakeWarehouse([OK]);
  const turn = await runTurn({ cfg: CFG, pack: PACK, question: "total spend", deps: { ...model, ...wh } });
  assert.equal(turn.meta.contextFull, true);
});

test("runTurn: aborting mid-query rejects with the cancellation", async () => {
  const abort = new AbortController();
  const model = fakeModel([SQL]);
  const wh = fakeWarehouse([async () => {
    abort.abort(new CancelledError("Client disconnected"));
    throw abort.signal.reason;
  }]);
  await assert.rejects(
    runTurn({ cfg: CFG, pack: PACK, question: "total spend", signal: abort.signal, deps: { ...model, ...wh } }),
    (e) => e.code === "CANCELLED"
  );
});

/* --------------------------------------------------------------- summary */

test("summaryPrompt: a truncated result warns against totals and gives computed stats", () => {
  const rows = Array.from({ length: 40 }, (_, i) => [`p${i}`, String(i + 1)]);
  const text = summaryPrompt("spend by platform", {
    columns: [{ name: "platform", type: "STRING" }, { name: "spend", type: "DOUBLE" }],
    rows, rowCount: 40, truncated: true
  });
  assert.match(text, /cut off at this limit/);
  assert.match(text, /do not state totals/);
  assert.match(text, /First 15 of the 40 returned rows/);
  assert.match(text, /spend: sum 820, min 1, max 40, avg 20\.5/);
});

test("summaryPrompt: a small complete result is sent whole, without stats", () => {
  const text = summaryPrompt("q", { columns: [{ name: "n", type: "BIGINT" }], rows: [["3"]], rowCount: 1, truncated: false });
  assert.match(text, /complete result/);
  assert.match(text, /All rows/);
  assert.doesNotMatch(text, /Computed over/);
  assert.doesNotMatch(text, /do not state totals/);
});

/* ------------------------------------------------------- context overflow */

const OVERFLOW = new Error('Ollama error 400: {"error":"the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length"}');

function widePack(instructions = "") {
  const tables = [];
  for (let i = 0; i < 8; i++) {
    const columns = [];
    for (let j = 0; j < 60; j++) columns.push({ name: `attr_${i}_${j}`, type: "STRING", comment: `Business meaning of attribute ${j}, used across several reports` });
    tables.push({ full_name: `c.s.t${i}`, description: "", synonyms: [], columns });
  }
  return { ...PACK, instructions, tables };
}

/** Rejects any conversation whose system prompt is longer than maxChars,
 *  the way a real Ollama with a smaller usable window would. */
function cappedModel(maxChars) {
  const sizes = [];
  const chatStream = async (cfg, messages, opts, onToken) => {
    const system = messages[0].role === "system" ? messages[0].content : "";
    sizes.push(system.length);
    if (system.length > maxChars) throw OVERFLOW;
    opts.onStats?.({ model: "fake", prompt_eval_count: 100, eval_count: 10, eval_duration: 1e9 });
    return system ? SQL : "ok";
  };
  return { chatStream, sizes };
}

test("runTurn: a prompt Ollama rejects as too long is rebuilt smaller and retried", async () => {
  const model = cappedModel(12_000);
  const wh = fakeWarehouse([OK]);
  const turn = await runTurn({ cfg: CFG, pack: widePack(), question: "total spend", deps: { ...model, ...wh } });
  assert.equal(turn.kind, "sql");
  assert.equal(turn.attempts[0].status, "succeeded");
  assert.ok(model.sizes.length >= 2 && model.sizes[1] < model.sizes[0], `sizes: ${model.sizes}`);
  assert.ok(turn.meta.budget.budgetScale < 1);
  assert.equal(turn.meta.contextFull, true, "the footer should warn");
});

test("runTurn: gives a usable message when the prompt never fits", async () => {
  const model = cappedModel(100);
  const wh = fakeWarehouse([]);
  await assert.rejects(
    runTurn({ cfg: CFG, pack: widePack(), question: "total spend", deps: { ...model, ...wh } }),
    (e) => e.code === "CONTEXT_OVERFLOW" && /Raise "Context window" in Settings/.test(e.message) && /longer than the context length/.test(e.message)
  );
  assert.equal(model.sizes.length, 3, "first try plus two smaller rebuilds");
});

test("runTurn: points at the instructions when they are what doesn't fit", async () => {
  const model = cappedModel(100);
  await assert.rejects(
    runTurn({ cfg: CFG, pack: widePack("Always apply the fiscal calendar. ".repeat(400)), question: "x", deps: { ...model, ...fakeWarehouse([]) } }),
    /workspace instructions alone are about [\d,]+ tokens/
  );
});

test("runTurn: other Ollama errors are not retried", async () => {
  const model = fakeModel([new Error("Ollama error 500: model runner crashed")]);
  await assert.rejects(
    runTurn({ cfg: CFG, pack: PACK, question: "x", deps: { ...model, ...fakeWarehouse([]) } }),
    /runner crashed/
  );
  assert.equal(model.calls.length, 1);
});
