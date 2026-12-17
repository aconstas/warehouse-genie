const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildSystemPrompt, tablesInSql, fitHistory, relevantRelationships, fitTable,
  estimateTokens, repairMessage, historyEntry, pendingQuestions, replayMessages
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
  const long = "x".repeat(4000);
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

/* ------------------------------------------------------ clarifications */

test("historyEntry: remembers successful SQL and clarifying questions", () => {
  assert.deepEqual(
    historyEntry("q", { kind: "sql", attempts: [{ sql: "bad", status: "failed" }, { sql: "SELECT 1", status: "succeeded" }] }),
    { question: "q", sql: "SELECT 1" }
  );
  assert.deepEqual(
    historyEntry("q", { kind: "text", text: "Which tier?", attempts: [] }),
    { question: "q", text: "Which tier?" }
  );
});

test("historyEntry: forgets failed and blocked turns", () => {
  assert.equal(historyEntry("q", { kind: "sql", attempts: [{ sql: "x", status: "failed" }], result: null }), null);
  assert.equal(historyEntry("q", { kind: "text", text: "blocked", attempts: [{ sql: "DROP", status: "blocked" }] }), null);
});

test("pendingQuestions: collects user messages since the last SQL turn", () => {
  assert.deepEqual(pendingQuestions([]), []);
  assert.deepEqual(pendingQuestions([{ question: "a", sql: "SELECT 1" }]), []);
  assert.deepEqual(
    pendingQuestions([
      { question: "old", sql: "SELECT 1" },
      { question: "GMA winrate", text: "Which tier?" },
      { question: "T1", text: "Which cut?" }
    ]),
    ["GMA winrate", "T1"]
  );
});

test("fitHistory: never cuts into an open clarification chain", () => {
  const chain = Array.from({ length: 6 }, (_, i) => ({ question: `q${i}`, text: "Which one?" }));
  const { turns } = fitHistory([{ question: "old", sql: "SELECT 1" }, ...chain], 8192);
  assert.deepEqual(turns.map((t) => t.question), ["old", "q0", "q1", "q2", "q3", "q4", "q5"]);

  // Kept whole even past the history share of a small window
  const long = chain.map((t) => ({ ...t, text: "x".repeat(600) }));
  assert.deepEqual(fitHistory(long, 2048).turns.map((t) => t.question), ["q0", "q1", "q2", "q3", "q4", "q5"]);

  // Once SQL answers the chain, it is ordinary history again: oldest left out
  // first once the turns outgrow the share.
  const closed = [...long, { question: "done", sql: "SELECT 2" }];
  const fit = fitHistory(closed, 4096);
  assert.equal(fit.turns.at(-1).question, "done");
  assert.ok(fit.dropped > 0);
  assert.equal(fit.turns.length + fit.dropped, closed.length);
  assert.equal(fit.turns[0].question, closed[fit.dropped].question);
});

test("fitHistory: no fixed turn count — short turns all fit", () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ question: `q${i}`, sql: `SELECT ${i}`, summary: "ok" }));
  assert.equal(fitHistory(history, 8192).turns.length, 10);
});

test("historyEntry: keeps the summary and the rewritten question", () => {
  const turn = { kind: "sql", interpreted: "Monthly GMA T1 win rate", summary: "It rose.", attempts: [{ sql: "SELECT 1", status: "succeeded" }] };
  assert.deepEqual(historyEntry("by month", turn), { question: "by month", standalone: "Monthly GMA T1 win rate", sql: "SELECT 1", summary: "It rose." });
});

test("replayMessages: a past result opens the next user message", () => {
  const turns = [
    { question: "a", standalone: "A?", sql: "SELECT 1", summary: "One." },
    { question: "b", text: "Which one?" }
  ];
  assert.deepEqual(replayMessages(turns, "c").map((m) => [m.role, m.content]), [
    ["user", "A?"],
    ["assistant", "```sql\nSELECT 1\n```"],
    ["user", "(Result of your last query, as shown to me) One.\n\nb"],
    ["assistant", "Which one?"],
    ["user", "c"]
  ]);
  assert.deepEqual(replayMessages([], "q"), [{ role: "user", content: "q" }]);
});

test("clarification: a reply is retrieved together with the question it answers", async () => {
  // Fillers outrank the win-rate table on the bare reply, and maxTables leaves
  // room for only a few, so "last touch channel" alone loses the table.
  const filler = (i) => ({ full_name: `c.s.filler_${i}`, description: "channel touch report", synonyms: [], columns: [{ name: "id", type: "BIGINT" }] });
  const target = { full_name: "c.s.gma_t1_win_rate", description: "GMA T1 win rate by audience cut", synonyms: [], columns: [{ name: "win_rate", type: "DOUBLE" }] };
  const p = pack([...Array.from({ length: 6 }, (_, i) => filler(i)), target]);
  const cfg = { ...LEXICAL, maxTables: 3 };
  const history = [
    { question: "can you show me the GMA winrate over 2026?", text: "Which site tier: T1 or T3?" },
    { question: "GMA T1", text: "Which audience cut?" }
  ];

  const alone = await buildSystemPrompt({ cfg, pack: p, question: "last touch channel" });
  assert.ok(!alone.tablesUsed.includes("c.s.gma_t1_win_rate"), "sanity: the bare reply doesn't retrieve it");

  const built = await buildSystemPrompt({ cfg, pack: p, question: "last touch channel", history });
  assert.ok(built.tablesUsed.includes("c.s.gma_t1_win_rate"));
  assert.deepEqual(built.history, history);
  assert.match(built.prompt, /Never ask again for something the user already told you/);
});

test("repairMessage: clips very long errors", () => {
  const msg = repairMessage("E".repeat(10_000));
  assert.ok(msg.length < 2300);
  assert.match(msg, /truncated/);
});
