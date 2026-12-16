/**
 * Builds the system prompt and sizes it to the model's context window.
 *
 * A prompt that doesn't fit num_ctx either gets silently trimmed (older
 * Ollama: schema or history vanish without a trace) or rejected with a 400
 * (newer Ollama). Instead the prompt is assembled against an explicit budget:
 *
 *   num_ctx − room for the answer − room for repair rounds − the conversation
 *
 * Within that, tables come first (highest-ranked first). When they don't all
 * fit in full, wide tables are trimmed to their most relevant columns, and
 * only if that still isn't enough are the lowest-ranked tables left out.
 * Pinned tables (the ones a follow-up builds on) are kept the longest.
 */

const { retrieve, tokenize, score } = require("./retrieval");

/** Schema text is dense with identifiers (col_12_x tokenizes badly), so this is
 *  deliberately pessimistic next to the ~4 chars/token of English prose. */
const CHARS_PER_TOKEN = 3;
const MESSAGE_OVERHEAD = 8;            // chat-template tokens around each message
const ANSWER_RESERVE = 1024;           // the SQL (plus any reasoning before it)
const REPAIR_RESERVE = 600;            // per retry: the failed SQL + the error text
const HISTORY_SHARE = 0.2;             // at most this much of num_ctx for past turns
const MAX_HISTORY_TURNS = 4;
const EXAMPLE_SHARE = 0.25;            // examples get up to this much of the prompt budget
const RELATIONSHIP_SHARE = 0.1;
const MIN_COLUMNS = 5;                 // below this a trimmed table isn't worth including
const TRIMMED_COMMENT_CHARS = 100;
const MAX_ERROR_CHARS = 2000;          // Databricks error text fed back for a repair

function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / CHARS_PER_TOKEN);
}

/* ------------------------------------------------------------ table render */

function tableHeader(t) {
  const synonyms = t.synonyms?.length ? `\n(also known as: ${t.synonyms.join(", ")})` : "";
  return `TABLE ${t.full_name}${t.description ? `\n${t.description}` : ""}${synonyms}`;
}

function columnLine(c, { trimComment = false } = {}) {
  let comment = c.comment || "";
  if (trimComment && comment.length > TRIMMED_COMMENT_CHARS) comment = comment.slice(0, TRIMMED_COMMENT_CHARS - 1) + "…";
  return `  ${c.name} ${c.type}${comment ? ` -- ${comment}` : ""}`;
}

/** Full table, or only the columns whose indexes are in `keep`. */
function renderTable(t, keep = null) {
  const columns = t.columns || [];
  if (!keep) return [tableHeader(t), ...columns.map((c) => columnLine(c))].join("\n");
  const shown = columns.filter((_, i) => keep.has(i)).map((c) => columnLine(c, { trimComment: true }));
  const omitted = columns.length - shown.length;
  return [tableHeader(t), ...shown, ...(omitted ? [`  -- (${omitted} more columns not shown)`] : [])].join("\n");
}

const KEY_NAME = /(^id$|_id$|_key$|_sk$)/i;
const TIME_TYPE = /\b(date|timestamp)/i;

/** Column indexes, most worth keeping first: words from the question, then
 *  join keys and dates (needed to join and to filter by period), then the rest
 *  in schema order. */
function columnPriority(t, questionTokens) {
  return (t.columns || [])
    .map((c, i) => {
      const relevance = score(questionTokens, tokenize(`${c.name} ${c.comment || ""}`));
      const structural = KEY_NAME.test(c.name) || TIME_TYPE.test(c.type || "") ? 1 : 0;
      return { i, relevance, structural };
    })
    .sort((a, b) => b.relevance - a.relevance || b.structural - a.structural || a.i - b.i)
    .map((x) => x.i);
}

/**
 * Render a table within `cap` tokens: in full if it fits, otherwise its most
 * relevant columns. Returns null when not even MIN_COLUMNS fit.
 */
function fitTable(t, cap, questionTokens, { minColumns = MIN_COLUMNS } = {}) {
  const full = renderTable(t);
  if (estimateTokens(full) <= cap) return { text: full, shown: (t.columns || []).length, total: (t.columns || []).length };

  const columns = t.columns || [];
  let used = estimateTokens(tableHeader(t)) + estimateTokens("  -- (999 more columns not shown)") + 1;
  const keep = new Set();
  for (const i of columnPriority(t, questionTokens)) {
    const cost = estimateTokens(columnLine(columns[i], { trimComment: true })) + 1;
    if (used + cost > cap) continue; // a cheaper column further down may still fit
    keep.add(i);
    used += cost;
  }
  if (keep.size < Math.min(minColumns, columns.length)) return null;
  return { text: renderTable(t, keep), shown: keep.size, total: columns.length };
}

/**
 * Fit an ordered list of tables (most important first) into `budget` tokens.
 * Budget is shared fairly: tables are sized smallest-first so whatever a
 * narrow table doesn't use goes to the wide ones. When even a trimmed table
 * won't fit its share, the lowest-ranked unpinned table is dropped and the
 * shares are recomputed.
 */
function fitTables(tables, budget, questionTokens, pinned = new Set()) {
  let list = tables.slice();
  const dropped = [];

  while (list.length) {
    const sizes = list.map((t) => estimateTokens(renderTable(t)) + 1);
    if (sizes.reduce((a, b) => a + b, 0) <= budget) {
      return { blocks: list.map((t) => ({ table: t, ...fitTable(t, Infinity, questionTokens) })), dropped };
    }

    const order = list.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
    const fitted = new Array(list.length);
    let remaining = budget;
    let left = list.length;
    let failed = false;
    for (const i of order) {
      const cap = Math.floor(remaining / left);
      const fit = fitTable(list[i], cap, questionTokens, { minColumns: list.length === 1 ? 1 : MIN_COLUMNS });
      if (!fit) { failed = true; break; }
      fitted[i] = { table: list[i], ...fit };
      remaining -= estimateTokens(fit.text) + 1;
      left -= 1;
    }
    if (!failed) return { blocks: fitted, dropped };

    if (list.length === 1) {
      // Not even one column fits: send the bare header so the model at least
      // knows the table exists. overBudget will flag this to the user.
      return { blocks: [{ table: list[0], text: tableHeader(list[0]), shown: 0, total: (list[0].columns || []).length }], dropped };
    }
    let dropAt = list.length - 1;
    while (dropAt > 0 && pinned.has(list[dropAt].full_name.toLowerCase())) dropAt -= 1;
    dropped.push(list[dropAt].full_name);
    list = list.filter((_, i) => i !== dropAt);
  }
  return { blocks: [], dropped };
}

/* --------------------------------------------------- conversation context */

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pack tables a statement queries. Matches the fully qualified name (with or
 * without backticks), schema.table, or a bare table name right after FROM/JOIN.
 */
function tablesInSql(sql, tables) {
  const text = String(sql || "").replace(/`/g, "").toLowerCase();
  return (tables || []).filter((t) => {
    const parts = t.full_name.replace(/`/g, "").toLowerCase().split(".");
    const full = escapeRe(parts.join("."));
    const tail = escapeRe(parts.slice(-2).join("."));
    const bare = escapeRe(parts[parts.length - 1]);
    return new RegExp(`(^|[^a-z0-9_.])(${full}|${tail})($|[^a-z0-9_])`).test(text) ||
      new RegExp(`\\b(from|join)\\s+${bare}($|[^a-z0-9_.])`).test(text);
  }).map((t) => t.full_name);
}

/** The most recent turns that fit HISTORY_SHARE of the window, oldest first. */
function fitHistory(history, numCtx) {
  const cap = Math.floor(numCtx * HISTORY_SHARE);
  const kept = [];
  let used = 0;
  for (const turn of (history || []).slice(-MAX_HISTORY_TURNS).reverse()) {
    const cost = estimateTokens(turn.question) + estimateTokens(turn.sql) + 2 * MESSAGE_OVERHEAD + 4;
    if (used + cost > cap) break;
    kept.unshift(turn);
    used += cost;
  }
  return { turns: kept, tokens: used };
}

/** Relationship hints worth showing: those that only mention tables in the
 *  prompt (a hint that leads to a missing table invites invented columns), plus
 *  those that mention no pack table we can recognize. */
function relevantRelationships(relationships, allTables, selected) {
  const chosen = new Set(selected.map((t) => t.full_name.toLowerCase()));
  return (relationships || []).filter((r) => {
    if (!r.description?.trim()) return false;
    const mentioned = tablesInSql(r.description, allTables).map((n) => n.toLowerCase());
    // tablesInSql's FROM/JOIN rule doesn't apply to prose; also accept bare names.
    const text = r.description.toLowerCase();
    for (const t of allTables || []) {
      const bare = t.full_name.toLowerCase().split(".").pop();
      if (new RegExp(`(^|[^a-z0-9_.])${escapeRe(bare)}($|[^a-z0-9_])`).test(text)) mentioned.push(t.full_name.toLowerCase());
    }
    return mentioned.length === 0 || mentioned.every((n) => chosen.has(n));
  });
}

/* ------------------------------------------------------------ the builder */

function exampleBlock(ex) {
  return `Q: ${ex.question}\n\`\`\`sql\n${ex.sql.trim()}\n\`\`\`${ex.notes ? `\nNote: ${ex.notes}` : ""}`;
}

function rulesSection(rowLimit) {
  return [
    "## Rules",
    "- Use ONLY the tables and columns listed above. Never invent a table or column.",
    "- Always use fully qualified names (catalog.schema.table).",
    "- Prefer explicit column lists over SELECT *.",
    `- Add LIMIT ${rowLimit} to queries that return individual rows rather than aggregates — only the first ${rowLimit} rows are fetched.`,
    "- The app renders charts from your result set. If the user asks for a chart, graph, plot, or a trend/over-time/by-period view, just return the SQL for the underlying data (ordered sensibly, e.g. by the time column) — never reply that you cannot make visualizations.",
    "- If the question cannot be answered with these tables, or is ambiguous, reply in plain text (no SQL) explaining what you need.",
    "- Otherwise respond with exactly one ```sql fenced code block and nothing else."
  ].join("\n");
}

/**
 * Async because retrieval embeds the question (see lib/retrieval.js). Takes cfg
 * for the Ollama URL and embedding model; falls back to lexical ranking on its
 * own if either is unavailable, so callers never need to handle that.
 *
 * history = [{question, sql}] from earlier turns. A follow-up is retrieved
 * against the previous question too, and the tables the previous answer
 * queried are pinned into the prompt.
 *
 * Returns the prompt plus what went into it, including `history` — the turns
 * that fit, which the caller must replay as-is so the budget holds.
 *
 * `budgetScale` < 1 builds for a smaller window than configured. The agent
 * uses it to retry when Ollama rejects the prompt as too long: the estimate
 * is only an estimate, and Ollama's usable context can be below num_ctx.
 */
async function buildSystemPrompt({ cfg = {}, pack, question, history = [], deps = {}, budgetScale = 1 }) {
  const configuredCtx = cfg.numCtx || 8192;
  const numCtx = Math.floor(configuredCtx * budgetScale);
  const rowLimit = cfg.rowLimit || 1000;
  const maxRetries = cfg.maxRetries ?? 2;

  const { turns, tokens: historyTokens } = fitHistory(history, numCtx);
  const previous = turns[turns.length - 1];
  const pinned = previous ? tablesInSql(previous.sql, pack.tables) : [];
  const retrievalQuery = previous ? `${previous.question}\n${question}` : question;

  const retrieved = await retrieve({ cfg, pack, question: retrievalQuery, pinned, deps });

  const reserved = {
    answer: ANSWER_RESERVE,
    repairs: maxRetries * REPAIR_RESERVE,
    conversation: historyTokens + estimateTokens(question) + 2 * MESSAGE_OVERHEAD
  };
  const available = numCtx - reserved.answer - reserved.repairs - reserved.conversation;

  const preamble = "You are a senior analytics engineer writing Databricks SQL (Spark SQL dialect) against Unity Catalog tables.";
  const instructions = pack.instructions?.trim() ? `## Workspace instructions\n${pack.instructions.trim()}` : "";
  const rules = rulesSection(rowLimit);
  const fixedTokens = estimateTokens([preamble, instructions, rules].join("\n\n")) + 20; // + section headers

  const exampleTokens = retrieved.examples.reduce((sum, ex) => sum + estimateTokens(exampleBlock(ex)) + 1, 0);
  const allRelTokens = (pack.relationships || []).reduce((sum, r) => sum + estimateTokens(r.description) + 2, 0);
  const forTables = Math.max(0,
    available - fixedTokens -
    Math.min(exampleTokens, Math.floor(available * EXAMPLE_SHARE)) -
    Math.min(allRelTokens, Math.floor(available * RELATIONSHIP_SHARE)));

  const questionTokens = tokenize(question + (previous ? " " + previous.question : ""));
  const pinnedSet = new Set(retrieved.pinned.map((n) => n.toLowerCase()));
  const { blocks, dropped } = fitTables(retrieved.tables, forTables, questionTokens, pinnedSet);
  const tableText = blocks.map((b) => b.text).join("\n\n");
  let remaining = available - fixedTokens - estimateTokens(tableText);

  const selected = blocks.map((b) => b.table);
  const relationships = [];
  for (const r of relevantRelationships(pack.relationships, pack.tables, selected)) {
    const cost = estimateTokens(r.description) + 2;
    if (cost > remaining) continue;
    relationships.push(r);
    remaining -= cost;
  }

  const examples = [];
  for (const ex of retrieved.examples) {
    const cost = estimateTokens(exampleBlock(ex)) + 1;
    if (cost > remaining) continue;
    examples.push(ex);
    remaining -= cost;
  }

  const sections = [preamble];
  if (instructions) sections.push(instructions);
  sections.push(`## Available tables\n${tableText}`);
  if (relationships.length) {
    sections.push(`## Relationships and join hints\n${relationships.map((r) => `- ${r.description}`).join("\n")}`);
  }
  if (examples.length) sections.push(`## Example queries\n${examples.map(exampleBlock).join("\n\n")}`);
  sections.push(rules);
  const prompt = sections.join("\n\n");

  const promptTokens = estimateTokens(prompt);
  return {
    prompt,
    history: turns,
    tablesUsed: selected.map((t) => t.full_name),
    pinnedTables: retrieved.pinned,
    examplesUsed: examples.length,
    mode: retrieved.mode,
    scores: retrieved.scores,
    budget: {
      numCtx: configuredCtx,
      budgetScale,
      targetTokens: available,
      instructionTokens: estimateTokens(instructions),
      promptTokens,
      reserved,
      historyTurns: turns.length,
      historyDropped: Math.min(history.length, MAX_HISTORY_TURNS) - turns.length,
      trimmedTables: blocks.filter((b) => b.shown < b.total).map((b) => ({ name: b.table.full_name, shown: b.shown, total: b.total })),
      droppedTables: dropped,
      droppedExamples: retrieved.examples.length - examples.length,
      overBudget: promptTokens > available
    }
  };
}

/** Databricks error text for the repair prompt, capped so a stack-trace-sized
 *  message can't crowd out the schema. */
function repairMessage(error) {
  const text = String(error || "");
  const clipped = text.length > MAX_ERROR_CHARS ? text.slice(0, MAX_ERROR_CHARS) + "\n…(truncated)" : text;
  return `That query failed with this Databricks error:\n\n${clipped}\n\nFix the SQL. Respond with exactly one \`\`\`sql block.`;
}

module.exports = {
  buildSystemPrompt, renderTable, fitTable, fitTables, tablesInSql, fitHistory,
  relevantRelationships, estimateTokens, repairMessage, CHARS_PER_TOKEN
};
