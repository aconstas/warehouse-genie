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

/** Measured on a real pack (schema, column comments, instructions): 4.3
 *  chars/token on gemma4, 4.5 on qwen3.5. The old value of 3 overcounted by
 *  ~45%, which left out tables that would have fit — worse every turn as
 *  history took its share. 4 keeps a margin for identifier-dense schemas
 *  (col_12_x tokenizes badly); a prompt that still overflows is rejected by
 *  Ollama and rebuilt smaller (see the agent), so overcounting buys nothing. */
const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD = 8;            // chat-template tokens around each message
const ANSWER_RESERVE = 1024;           // the SQL (plus any reasoning before it)
const REPAIR_RESERVE = 600;            // per retry: the failed SQL + the error text
const HISTORY_SHARE = 0.2;             // at most this much of num_ctx for past turns
const MAX_SUMMARY_CHARS = 400;         // a past answer's summary, as replayed
const RESULT_LABEL = "(Result of your last query, as shown to me)";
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

/**
 * What to remember about a finished turn, or null to forget it.
 * A turn that ran SQL is remembered by its last successful statement and the
 * summary the user was shown. A turn where the model asked a clarifying
 * question (plain text, nothing executed) is remembered too: without it the
 * user's reply ("T1") reaches the model with no trace of the question it
 * answers, and the model just asks again. `standalone` is the turn's question
 * as the rewrite step read it (lib/rewrite.js), when it had one.
 */
function historyEntry(question, turn) {
  const standalone = turn?.interpreted ? { standalone: turn.interpreted } : {};
  const sql = turn?.attempts?.findLast((a) => a.status === "succeeded")?.sql;
  if (sql) {
    const summary = turn.summary ? { summary: String(turn.summary).slice(0, MAX_SUMMARY_CHARS) } : {};
    return { question, ...standalone, sql, ...summary };
  }
  if (turn?.kind === "text" && !turn.attempts?.length && turn.text) return { question, ...standalone, text: turn.text };
  return null;
}

function sqlReply(turn) {
  return "```sql\n" + turn.sql + "\n```";
}

/** What the user saw for a past SQL answer. Without it the model only knows
 *  what it queried, so "the one you already showed" points at nothing. */
function resultNote(turn) {
  return turn?.sql && turn.summary ? `${RESULT_LABEL} ${turn.summary}\n\n` : "";
}

/**
 * The conversation as chat messages for the SQL call, ending with `question`.
 * Each past question is replayed as the rewrite step read it, since that
 * version stands on its own. A past answer's result opens the user's next
 * message, the way a tool result follows a tool call: put inside the
 * assistant's message instead, small models start writing made-up result
 * lines of their own after the SQL.
 */
function replayMessages(turns, question) {
  const messages = [];
  let note = "";
  for (const t of turns || []) {
    messages.push({ role: "user", content: note + (t.standalone || t.question) });
    messages.push({ role: "assistant", content: t.sql ? sqlReply(t) : t.text || "" });
    note = resultNote(t);
  }
  messages.push({ role: "user", content: note + question });
  return messages;
}

/** The user's messages since the last turn that ran SQL, oldest first: the
 *  original question plus every reply to a clarifying question. Empty when no
 *  clarification is open. */
function pendingQuestions(history) {
  const out = [];
  for (let i = (history || []).length - 1; i >= 0 && !history[i].sql; i--) out.unshift(history[i].question);
  return out;
}

function turnTokens(turn) {
  // The larger of the raw and rewritten question: the rewrite call replays one,
  // the SQL call the other.
  const question = Math.max(estimateTokens(turn.question), estimateTokens(turn.standalone));
  return question + estimateTokens(turn.sql ? sqlReply(turn) + resultNote(turn) : turn.text) + 2 * MESSAGE_OVERHEAD;
}

/**
 * The most recent turns that fit `share` of the window, oldest first. When
 * the conversation outgrows that, the oldest turns are left out: the system
 * prompt is built separately and is never part of what gets cut.
 * An open clarification chain is always kept whole, whatever it costs: cut
 * into it and the model loses the question the latest reply answers.
 */
function fitHistory(history, numCtx, { share = HISTORY_SHARE } = {}) {
  const all = history || [];
  const open = pendingQuestions(all).length;
  const cap = Math.floor(numCtx * share);
  const kept = [];
  let used = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const cost = turnTokens(all[i]);
    const required = i >= all.length - open;
    if (!required && used + cost > cap) break;
    kept.unshift(all[i]);
    used += cost;
  }
  return { turns: kept, tokens: used, dropped: all.length - kept.length };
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
    "- When the user answers one of your clarifying questions, combine that answer with their original question and everything they have told you since. Never ask again for something the user already told you.",
    "- Otherwise respond with exactly one ```sql fenced code block and nothing else."
  ].join("\n");
}

/**
 * Async because retrieval embeds the question (see lib/retrieval.js). Takes cfg
 * for the Ollama URL and embedding model; falls back to lexical ranking on its
 * own if either is unavailable, so callers never need to handle that.
 *
 * history = [{question, sql, summary?} | {question, text}] from earlier turns
 * (see historyEntry). The tables the previous answer queried are pinned into
 * the prompt. `standalone` is the latest message rewritten to stand on its own
 * (lib/rewrite.js); retrieval uses it when there is one. Without it, a
 * follow-up is retrieved against the previous question too, and while a
 * clarification is open every user message since the last SQL turn counts as
 * part of the question: "T1" alone would retrieve nothing useful.
 *
 * Returns the prompt plus what went into it, including `history` — the turns
 * that fit, which the caller must replay as-is so the budget holds.
 *
 * `budgetScale` < 1 builds for a smaller window than configured. The agent
 * uses it to retry when Ollama rejects the prompt as too long: the estimate
 * is only an estimate, and Ollama's usable context can be below num_ctx.
 */
async function buildSystemPrompt({ cfg = {}, pack, question, standalone = null, history = [], deps = {}, budgetScale = 1 }) {
  const configuredCtx = cfg.numCtx || 8192;
  const numCtx = Math.floor(configuredCtx * budgetScale);
  const rowLimit = cfg.rowLimit || 1000;
  const maxRetries = cfg.maxRetries ?? 2;

  const { turns, tokens: historyTokens, dropped: historyDropped } = fitHistory(history, numCtx);
  const previous = turns.findLast((t) => t.sql);
  const pinned = previous ? tablesInSql(previous.sql, pack.tables) : [];
  const retrievalQuery = standalone ||
    [...(previous ? [previous.question] : []), ...pendingQuestions(turns), question].join("\n");

  const retrieved = await retrieve({ cfg, pack, question: retrievalQuery, pinned, deps });

  const reserved = {
    answer: ANSWER_RESERVE,
    repairs: maxRetries * REPAIR_RESERVE,
    conversation: historyTokens + estimateTokens(standalone || question) + 2 * MESSAGE_OVERHEAD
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

  const questionTokens = tokenize(retrievalQuery);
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
      historyDropped,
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
  historyEntry, pendingQuestions, replayMessages, relevantRelationships, estimateTokens, repairMessage, CHARS_PER_TOKEN
};
