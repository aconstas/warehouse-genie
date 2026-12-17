/**
 * Rewrites the latest message into a question that stands on its own.
 *
 * Follow-ups lean on the conversation: "the one you already showed", "same
 * for T3", or just "T1" as the answer to a clarifying question. Retrieval, the
 * SQL call and the result summary all do better with a self-contained question
 * ("Monthly GMA T1 luxury win rate for 2026"). So before anything else, one
 * short model call rewrites the latest message using the conversation so far.
 * This is the "condense question" step of conversational retrieval, and it
 * splits "understand the question" from "write SQL" — a small local model does
 * each better on its own.
 *
 * This call carries no schema, so it can afford far more history than the SQL
 * call: REWRITE_SHARE of the window, oldest turns left out first when the
 * conversation outgrows it. The instructions are never part of what is cut.
 *
 * The rewrite is an aid, never a requirement: on any failure the turn goes on
 * with the raw message and lib/prompt.js's own follow-up handling.
 */

const lmstudio = require("./lmstudio");
const { fitHistory } = require("./prompt");

const REWRITE_SHARE = 0.4;      // of num_ctx for the transcript
const MAX_QUESTION_CHARS = 600; // longer than this isn't a question, it's an essay
const SQL_CHARS = 500;          // past SQL, flattened, as the rewriter sees it

// Worked examples matter more than rules for a small model. They are kept
// domain-neutral on purpose so they don't steer any one pack.
const INSTRUCTIONS = [
  "You rewrite the latest message in a data-analysis chat as one short standalone question, worded as the user would ask it, that can be understood without the conversation.",
  "- Resolve references like \"that\", \"it\", \"the same\", \"the one you showed\" using the conversation.",
  "- If the latest message changes one part of an earlier question (\"what about X?\", \"and for Y?\"), repeat that earlier question with only that part changed.",
  "- If the latest message answers a clarifying question, combine the answer with the question it answers.",
  "- Keep every detail the user gave: metrics, segments, filters, time periods, grouping, and any table or column names.",
  "- Never include the assistant's questions or options, and never copy numbers or results from earlier answers.",
  "- Do not add details the user did not give or imply. Do not answer the question, write SQL, or ask anything.",
  "- If the latest message is already clear on its own, or starts a new topic, return it unchanged.",
  "Reply with only the rewritten question, on one line.",
  "",
  "Examples:",
  "User: total sales by region last quarter / Assistant ran a query / Latest: and for Canada? -> Total sales by region in Canada last quarter",
  "User: how many orders last month? / Assistant asked: Online or in-store? / Latest: online -> How many online orders last month?",
  "User: revenue for March / Assistant said: Revenue was 1.2M. / Latest: break that down by week -> Revenue for March broken down by week",
  "User: top 5 products by margin / Assistant ran a query / Latest: what's the weather like? -> what's the weather like?"
].join("\n");

function clip(text, max) {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** The conversation as plain text. Raw user messages, not earlier rewrites:
 *  this is where a misread gets the chance to be read again. */
function transcript(turns) {
  return turns.map((t) => {
    const user = `User: ${t.question}`;
    if (t.sql) {
      const said = t.summary ? `\nAssistant said: ${t.summary}` : "";
      return `${user}\nAssistant ran: ${clip(t.sql.replace(/\s+/g, " ").trim(), SQL_CHARS)}${said}`;
    }
    return `${user}\nAssistant asked: ${t.text}`;
  }).join("\n\n");
}

/** The model's reply as a usable question, or null. */
function cleanRewrite(text) {
  const line = String(text || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  const q = line
    .replace(/^(standalone|rewritten)?\s*question\s*:\s*/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim();
  if (!q || q.length > MAX_QUESTION_CHARS) return null;
  if (/^```|^(select|with)\s/i.test(q)) return null; // it answered instead of rewriting
  return q;
}

/**
 * Returns { question, rewritten, dropped, error? }. `question` is the rewrite,
 * or the original message when there was nothing to rewrite against or the
 * rewrite failed. `dropped` counts earlier turns left out of the transcript.
 * Only a cancelled turn (signal aborted) throws.
 */
async function rewriteQuestion({ cfg, history = [], question, chatStream = lmstudio.chatStream, onStats = null, signal = null }) {
  if (!history.length) return { question, rewritten: false, dropped: 0 };

  const numCtx = cfg.numCtx || lmstudio.DEFAULT_NUM_CTX;
  const { turns, dropped } = fitHistory(history, numCtx, { share: REWRITE_SHARE });
  const messages = [
    { role: "system", content: INSTRUCTIONS },
    { role: "user", content: `Conversation so far:\n\n${transcript(turns)}\n\nLatest message: ${question}\n\nStandalone question:` }
  ];

  try {
    const reply = await chatStream(cfg, messages, { temperature: 0, onStats, signal });
    const rewritten = cleanRewrite(reply);
    if (!rewritten) {
      console.warn("[rewrite] unusable reply; using the message as asked");
      return { question, rewritten: false, dropped, error: "unusable rewrite" };
    }
    return { question: rewritten, rewritten: true, dropped };
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn(`[rewrite] skipped: ${e.message}`);
    return { question, rewritten: false, dropped, error: e.message };
  }
}

module.exports = { rewriteQuestion, cleanRewrite, transcript, REWRITE_SHARE };
