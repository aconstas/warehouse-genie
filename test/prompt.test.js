const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildSystemPrompt, tablesInSql, fitHistory, relevantRelationships, fitTable,
  estimateTokens, repairMessage
} = require("../lib/prompt");

const LEXICAL = { retrievalMode: "lexical" };

/** A table with `n` filler columns plus any named extras appended at the end. */
function wideTable(full_name, n, extras = [], description = "") {
  const columns = [];
  for (let j = 0; j < n; j++) {
    columns.push({ name: `attr_${j}`, type: "STRING", comment: `Descriptive business meaning of attribute ${j}, used by several reports` });
  }
  for (const name of extras) columns.push({ name, type: "DOUBLE", comment: "" });
  return { full_name, description, synonyms: [], columns };
}

function pack(tables, extra = {}) {
  return { name: "t", instructions: "", tables, relationships: [], examples: [], ...extra };
}

/* --------------------------------------------------------------- budget */

test("budget: a small pack goes in whole, nothing trimmed", async () => {
  const p = pack([wideTable("c.s.a", 5), wideTable("c.s.b", 5)]);
  const built = await buildSystemPrompt({ cfg: LEXICAL, pack: p, question: "anything" });
  assert.deepEqual(built.tablesUsed, ["c.s.a", "c.s.b"]);
  assert.deepEqual(built.budget.trimmedTables, []);
  assert.deepEqual(built.budget.droppedTables, []);
  assert.equal(built.budget.overBudget, false);
  assert.ok(built.prompt.includes("attr_4"));
});

test("budget: wide tables are trimmed to fit, keeping columns the question names", async () => {
  const tables = [];
  for (let i = 0; i < 8; i++) tables.push(wideTable(`c.s.t${i}`, 60, i === 3 ? ["net_revenue"] : []));
  const cfg = { ...LEXICAL, numCtx: 8192, maxTables: 8 };
  const built = await buildSystemPrompt({ cfg, pack: pack(tables), question: "total net_revenue by month" });

  const { budget } = built;
  assert.equal(budget.overBudget, false, "prompt must fit the space left for it");
  const available = cfg.numCtx - budget.reserved.answer - budget.reserved.repairs - budget.reserved.conversation;
  assert.ok(budget.promptTokens <= available, `${budget.promptTokens} > ${available}`);
  assert.ok(budget.trimmedTables.length > 0, "expected some tables to be trimmed");
  // net_revenue is the 61st column of t3 but matches the question, so it survives
  assert.ok(built.prompt.includes("net_revenue DOUBLE"));
  assert.match(built.prompt, /more columns not shown/);
});

test("budget: when trimming isn't enough, low-ranked tables are dropped but pinned ones stay", async () => {
  const tables = [];
  for (let i = 0; i < 8; i++) tables.push(wideTable(`c.s.t${i}`, 80));
  const history = [{ question: "count things", sql: "SELECT count(*) FROM c.s.t7" }];
  const cfg = { ...LEXICAL, numCtx: 3072, maxTables: 8 };
  const built = await buildSystemPrompt({ cfg, pack: pack(tables), question: "and per day?", history });

  assert.ok(built.budget.droppedTables.length > 0, "expected drops at a 3k context");
  assert.ok(built.tablesUsed.includes("c.s.t7"), "pinned table must survive");
  assert.ok(!built.budget.droppedTables.includes("c.s.t7"));
  assert.equal(built.budget.overBudget, false);
});

test("budget: the LIMIT rule matches the fetched row limit", async () => {
  const built = await buildSystemPrompt({ cfg: { ...LEXICAL, rowLimit: 250 }, pack: pack([wideTable("c.s.a", 3)]), question: "x" });
  assert.match(built.prompt, /Add LIMIT 250 /);
  assert.doesNotMatch(built.prompt, /LIMIT 1000/);
});

test("fitTable: returns null when not even five columns fit", () => {
  assert.equal(fitTable(wideTable("c.s.a", 50), 30, []), null);
  const fit = fitTable(wideTable("c.s.a", 50), 400, []);
  assert.ok(fit.shown >= 5 && fit.shown < 50);
  assert.ok(estimateTokens(fit.text) <= 400);
});

/* ------------------------------------------------------------ follow-ups */

test("follow-up: the previous answer's table is pinned even when the new words don't match it", async () => {
  const tables = [];
  for (let i = 0; i < 12; i++) tables.push(wideTable(`c.mkt.month_report_${i}`, 3, [], "monthly breakdown by month"));
  tables.push(wideTable("c.mkt.fact_spend", 3, ["spend"], "daily media spend by platform"));
  const history = [{ question: "total ad spend by platform", sql: "SELECT platform, SUM(spend) FROM c.mkt.fact_spend GROUP BY 1" }];

  const alone = await buildSystemPrompt({ cfg: { ...LEXICAL, maxTables: 4 }, pack: pack(tables), question: "now break that out by month" });
  assert.ok(!alone.tablesUsed.includes("c.mkt.fact_spend"), "sanity: without history the table is not retrieved");

  const built = await buildSystemPrompt({ cfg: { ...LEXICAL, maxTables: 4 }, pack: pack(tables), question: "now break that out by month", history });
  assert.equal(built.tablesUsed[0], "c.mkt.fact_spend");
  assert.deepEqual(built.pinnedTables, ["c.mkt.fact_spend"]);
  assert.equal(built.history.length, 1);
});

test("tablesInSql: finds tables however they are written", () => {
  const tables = [{ full_name: "main.gold.orders" }, { full_name: "main.gold.customers" }, { full_name: "main.gold.order_items" }];
  assert.deepEqual(tablesInSql("SELECT * FROM `main`.`gold`.`orders` o", tables), ["main.gold.orders"]);
  assert.deepEqual(tablesInSql("SELECT * FROM gold.customers", tables), ["main.gold.customers"]);
  assert.deepEqual(tablesInSql("select 1 from orders join customers c on 1=1", tables), ["main.gold.orders", "main.gold.customers"]);
  // a column that merely contains a table's name is not a reference
  assert.deepEqual(tablesInSql("SELECT orders_count FROM main.gold.order_items", tables), ["main.gold.order_items"]);
});

test("fitHistory: keeps the newest turns that fit, oldest first", () => {
  const long = "x".repeat(3000);
  const history = [
    { question: "q1", sql: long }, { question: "q2", sql: long },
    { question: "q3", sql: "SELECT 3" }, { question: "q4", sql: "SELECT 4" }
  ];
  const { turns } = fitHistory(history, 8192); // 20% of 8k ≈ 1600 tokens: one long turn fits, not two
  assert.deepEqual(turns.map((t) => t.question), ["q2", "q3", "q4"]);
});

/* ---------------------------------------------------------- relationships */

test("relationships: only hints between tables in the prompt are kept", () => {
  const all = [{ full_name: "c.s.fact" }, { full_name: "c.s.dim_campaigns" }, { full_name: "c.s.dim_users" }];
  const rels = [
    { description: "fact.campaign_id joins to dim_campaigns.campaign_id" },
    { description: "fact.user_id joins to dim_users.user_id" },
    { description: "Fiscal weeks start on Monday" },
    { description: "" }
  ];
  const kept = relevantRelationships(rels, all, [{ full_name: "c.s.fact" }, { full_name: "c.s.dim_campaigns" }]);
  assert.deepEqual(kept.map((r) => r.description), [
    "fact.campaign_id joins to dim_campaigns.campaign_id",
    "Fiscal weeks start on Monday"
  ]);
});

test("repairMessage: clips very long errors", () => {
  const msg = repairMessage("E".repeat(10_000));
  assert.ok(msg.length < 2300);
  assert.match(msg, /truncated/);
});
