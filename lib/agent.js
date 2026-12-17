const lmstudio = require("./lmstudio");
const databricks = require("./databricks");
const { checkReadOnly, isReadOnly } = require("./sqlGuard");
const { buildSystemPrompt, repairMessage, historyEntry, pendingQuestions, replayMessages } = require("./prompt");
const { rewriteQuestion } = require("./rewrite");

function extractSql(text) {
  const fence = text.match(/```sql\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  // Model sometimes answers with bare SQL — accept it if it looks like a statement
  if (/^\s*(select|with|show|describe)\b/i.test(text)) return text.trim();
  return null;
}

/* ------------------------------------------------------------- agent loop */

/** Share of the context at which we assume the conversation was cut. */
const CONTEXT_FULL_SHARE = 0.95;

/** When LM Studio rejects the prompt as too long, rebuild it for this share of
 *  the previous window and try again, at most MAX_SHRINKS times. */
const SHRINK_FACTOR = 0.65;
const MAX_SHRINKS = 2;

/** A prompt over the loaded context. LM Studio: "Trying to keep the first N
 *  tokens when context the overflows. However, the model is loaded with
 *  context length of only M tokens…"; the rest are other servers' wordings. */
function isContextOverflow(e) {
  return /context the overflows|context length of only|longer than the context length|exceeds (the )?(model'?s? )?context|context length exceeded|maximum context length/i
    .test(e?.message || "");
}

function contextOverflowError(budget, cause, model) {
  const ctx = budget.numCtx.toLocaleString("en-US");
  const parts = [
    `The prompt didn't fit the model's ${ctx}-token context, even after trimming it to ${Math.round(budget.budgetScale * 100)}% of that.`,
    `Load the model in LM Studio with a larger context length — 16384 or more — (model settings → Context Length, or: lms load ${model || "<model>"} --context-length 16384), or lower "Max tables" in Settings.`
  ];
  if (budget.instructionTokens > budget.targetTokens / 3) {
    parts.push(`The workspace instructions alone are about ${budget.instructionTokens.toLocaleString("en-US")} tokens — shortening them would help most.`);
  }
  const err = new Error(`${parts.join(" ")} (LM Studio: ${cause.message.replace(/^LM Studio error( \d+)?:\s*/, "").slice(0, 200)})`);
  err.code = "CONTEXT_OVERFLOW";
  return err;
}

/**
 * The settings a turn runs with: the chat model LM Studio will answer with and
 * the context length it is loaded with, which the prompt is sized to. Falls
 * back to the "Context length" setting when LM Studio doesn't report it.
 */
async function resolveTurnConfig(cfg, { resolveModel = lmstudio.resolveChatModel, signal = null } = {}) {
  const { model, contextLength } = await resolveModel(cfg, { signal });
  return {
    ...cfg,
    chatModel: model,
    numCtx: contextLength || cfg.numCtx || lmstudio.DEFAULT_NUM_CTX,
    contextSource: contextLength ? "lmstudio" : "settings"
  };
}

/**
 * Run one turn. history = [{question, sql} | {question, text}] from earlier
 * turns in this conversation (see historyEntry in lib/prompt.js).
 * Returns { kind: "sql"|"text", attempts, result?, summary?, text?, meta, stats }
 *
 * With earlier turns, the message is first rewritten to stand on its own (see
 * lib/rewrite.js); that version drives retrieval, the SQL call and the summary,
 * and is returned as `interpreted` (null when it didn't change the message).
 *
 * Optional onEvent(event) is called as the turn progresses so callers can stream
 * the experience live. Event shapes:
 *   { type: "phase",         phase, attempt }   status transitions
 *   { type: "interpreted",   question }         the message as the rewrite read it
 *   { type: "gen_token",     text }             model tokens while writing SQL/clarification
 *   { type: "sql",           sql, attempt }     the finalized SQL about to run
 *   { type: "attempt",       attempt }          an attempt's outcome ({sql,status,error?,fatal?})
 *   { type: "result",        result }           the successful result set
 *   { type: "summary_token", text }             model tokens while summarizing
 *   { type: "text",          text }             a plain-text (non-SQL) answer
 *
 * `signal` aborts the whole turn (the user left): in-flight generation stops
 * and a running query is cancelled on the warehouse. The turn then rejects
 * with the signal's reason.
 *
 * `deps` swaps the model, warehouse and embedding calls — for tests.
 */
async function runTurn({ cfg, pack, question, history = [], onEvent, signal = null, deps = {} }) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const chatStream = deps.chatStream || lmstudio.chatStream;
  const executeStatement = deps.executeStatement || databricks.executeStatement;
  const maxRetries = cfg.maxRetries ?? 2;
  // From here on cfg carries the model and the context length to size for.
  cfg = await resolveTurnConfig(cfg, { resolveModel: deps.resolveModel, signal });

  // Roll up timing across every LLM call in this turn (rewrite + generate +
  // retries + summarize) so callers can report inference speed.
  const startedAt = Date.now();
  const raw = { model: cfg.chatModel, llmCalls: 0, promptTokens: 0, genTokens: 0, genMs: 0, totalMs: 0, firstTokenMs: 0, contextFull: false };
  const onStats = (s) => {
    raw.llmCalls += 1;
    raw.promptTokens += s.promptTokens || 0;
    raw.genTokens += s.genTokens || 0;
    raw.genMs += s.genMs || 0;
    raw.totalMs += s.totalMs || 0;
    raw.firstTokenMs += s.firstTokenMs || 0;
    if (s.model) raw.model = s.model;
    // A backstop for the budget, not the main defence: one call that used
    // nearly the whole window may have been cut by LM Studio.
    if ((s.promptTokens || 0) + (s.genTokens || 0) >= cfg.numCtx * CONTEXT_FULL_SHARE) raw.contextFull = true;
  };

  // Understand the message in context before anything else (lib/rewrite.js).
  let interpreted = null;
  let rewriteDropped = 0;
  if (history.length) {
    emit({ type: "phase", phase: "understanding" });
    const r = await rewriteQuestion({ cfg, history, question, chatStream, onStats, signal });
    rewriteDropped = r.dropped;
    if (r.rewritten && r.question !== question) {
      interpreted = r.question;
      emit({ type: "interpreted", question: interpreted });
    }
  }
  const asked = interpreted || question;

  let built;
  let meta;
  const build = async (budgetScale) => {
    built = await buildSystemPrompt({ cfg, pack, question, standalone: interpreted, history, deps: deps.retrieval, budgetScale });
    meta = {
      tablesUsed: built.tablesUsed,
      pinnedTables: built.pinnedTables,
      examplesUsed: built.examplesUsed,
      retrievalMode: built.mode,
      budget: { ...built.budget, rewriteHistoryDropped: rewriteDropped }
    };
  };
  await build(1);

  // Repair rounds (failed SQL + the error) are kept apart from the prompt so
  // the conversation can be re-assembled around a rebuilt, smaller prompt.
  // The system prompt always comes first and whole; only history is trimmed.
  const repairs = [];
  const conversation = () => [
    { role: "system", content: built.prompt },
    ...replayMessages(built.history, asked),
    ...repairs
  ];

  const attempts = [];

  const finish = (turn) => ({
    ...turn,
    interpreted,
    meta: { ...meta, contextFull: raw.contextFull },
    stats: {
      model: raw.model,
      llmCalls: raw.llmCalls,
      promptTokens: raw.promptTokens,
      genTokens: raw.genTokens,
      genSeconds: +(raw.genMs / 1000).toFixed(2),
      totalModelSeconds: +(raw.totalMs / 1000).toFixed(2),
      firstTokenSeconds: +(raw.firstTokenMs / 1000).toFixed(2),
      wallSeconds: +((Date.now() - startedAt) / 1000).toFixed(2),
      genTokPerSec: raw.genMs ? +(raw.genTokens / (raw.genMs / 1000)).toFixed(1) : null,
      numCtx: cfg.numCtx,
      contextSource: cfg.contextSource
    }
  });

  const generate = async (attempt) => {
    for (let shrinks = 0; ; shrinks++) {
      emit({ type: "phase", phase: "generating", attempt });
      try {
        return await chatStream(cfg, conversation(), { onStats, signal }, (t) => emit({ type: "gen_token", text: t }));
      } catch (e) {
        if (!isContextOverflow(e)) throw e;
        raw.contextFull = true;
        if (shrinks >= MAX_SHRINKS) throw contextOverflowError(built.budget, e, cfg.chatModel);
        // LM Studio rejects before generating, so no tokens were streamed.
        // When it says how long the loaded context really is, size for that;
        // otherwise our token count was off — rebuild smaller either way.
        const actual = e.contextLength || lmstudio.contextLengthFromError(e.message);
        if (actual && actual < cfg.numCtx) {
          console.warn(`[turn] model is loaded with a ${actual}-token context, not ${cfg.numCtx}; rebuilding the prompt for it`);
          cfg = { ...cfg, numCtx: actual, contextSource: "lmstudio" };
          await build(1);
        } else {
          console.warn(`[turn] prompt rejected as too long at ${Math.round(built.budget.budgetScale * 100)}% budget; retrying smaller`);
          await build(built.budget.budgetScale * SHRINK_FACTOR);
        }
      }
    }
  };

  let response = await generate(0);
  let sql = extractSql(response);

  if (!sql) {
    // Model chose to clarify instead of generating SQL
    emit({ type: "text", text: response });
    return finish({ kind: "text", text: response, attempts });
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const guard = checkReadOnly(sql);
    if (!guard.ok) {
      const blocked = { sql, status: "blocked", error: `Blocked: ${guard.reason}.` };
      emit({ type: "attempt", attempt: blocked });
      return finish({
        kind: "text",
        text: `The generated statement was blocked because ${guard.reason}. This app only runs a single read-only (SELECT-style) statement.`,
        attempts: [...attempts, blocked]
      });
    }

    emit({ type: "phase", phase: "executing", attempt });
    emit({ type: "sql", sql, attempt });
    const result = await executeStatement(cfg, sql, { signal });

    if (result.ok) {
      const done = { sql, status: "succeeded" };
      attempts.push(done);
      emit({ type: "attempt", attempt: done });
      emit({ type: "result", result });
      emit({ type: "phase", phase: "summarizing", attempt });
      // After a clarification, the latest message ("last touch channel") only
      // means something together with the ones before it. The rewrite already
      // put them together; without one, join them here.
      const request = interpreted || [...pendingQuestions(built.history), question].join("\n");
      const summary = await summarize(cfg, request, result, { emit, onStats, signal, chatStream }).catch((e) => {
        if (signal?.aborted) throw e;
        return null;
      });
      return finish({ kind: "sql", attempts, result, summary });
    }

    const failed = { sql, status: "failed", error: result.error, ...(result.fatal ? { fatal: true } : {}) };
    attempts.push(failed);
    emit({ type: "attempt", attempt: failed });
    // A timeout or an auth/HTTP error isn't something rewriting the SQL can fix.
    if (result.fatal || attempt === maxRetries) {
      return finish({ kind: "sql", attempts, result: null, summary: null });
    }

    // Self-heal: feed the Databricks error back and ask for a fix
    repairs.push({ role: "assistant", content: "```sql\n" + sql + "\n```" });
    repairs.push({ role: "user", content: repairMessage(result.error) });
    response = await generate(attempt + 1);
    const fixed = extractSql(response);
    if (!fixed) {
      emit({ type: "text", text: response });
      return finish({ kind: "text", text: response, attempts });
    }
    sql = fixed;
  }
}

/* --------------------------------------------------------------- summary */

const SAMPLE_ROWS = 15;
const NUMERIC_TYPE = /^(tinyint|smallint|int|integer|bigint|long|float|double|real|decimal|numeric|byte|short)\b/i;

function toNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmt(n) {
  if (Number.isInteger(n)) return String(n);
  return String(+n.toPrecision(6));
}

/**
 * Totals the model can quote without adding up rows it can't see: per numeric
 * column, over every returned row. Only needed when the sample isn't everything.
 */
function columnStats(result) {
  const lines = [];
  result.columns.forEach((c, i) => {
    if (!NUMERIC_TYPE.test(c.type || "")) return;
    const values = result.rows.map((r) => toNumber(r[i])).filter((v) => v !== null);
    if (!values.length) return;
    const sum = values.reduce((a, b) => a + b, 0);
    lines.push(`- ${c.name}: sum ${fmt(sum)}, min ${fmt(Math.min(...values))}, max ${fmt(Math.max(...values))}, avg ${fmt(sum / values.length)}`);
  });
  return lines;
}

function summaryPrompt(question, result) {
  const sample = result.rows.slice(0, SAMPLE_ROWS);
  const partialSample = result.rows.length > sample.length;
  const stats = partialSample ? columnStats(result) : [];
  const lines = [
    `Question: ${question}`,
    `Columns: ${result.columns.map((c) => c.name).join(", ")}`,
    result.truncated
      ? `Rows returned: ${result.rowCount} — the result was cut off at this limit; more rows exist that you cannot see.`
      : `Rows returned: ${result.rowCount} (complete result).`,
    partialSample
      ? `First ${sample.length} of the ${result.rowCount} returned rows (JSON): ${JSON.stringify(sample)}`
      : `All rows (JSON): ${JSON.stringify(sample)}`
  ];
  if (stats.length) lines.push(`Computed over all ${result.rowCount} returned rows:`, ...stats);
  lines.push(
    "",
    "Answer the question in 1-2 plain sentences using only this data. Only state numbers that appear above.",
    ...(result.truncated
      ? ["The result is incomplete, so do not state totals, counts or rankings for the full data set — say the answer is based on the first rows returned."]
      : []),
    "No preamble, no markdown."
  );
  return lines.join("\n");
}

async function summarize(cfg, question, result, { emit = () => {}, onStats = null, signal = null, chatStream = lmstudio.chatStream } = {}) {
  const text = await chatStream(cfg, [{ role: "user", content: summaryPrompt(question, result) }],
    { temperature: 0.2, onStats, signal },
    (t) => emit({ type: "summary_token", text: t }));
  return text.trim().slice(0, 600);
}

module.exports = {
  runTurn, resolveTurnConfig, buildSystemPrompt, isReadOnly, extractSql, summaryPrompt, isContextOverflow,
  historyEntry, pendingQuestions
};
