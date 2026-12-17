const express = require("express");
const path = require("path");
const crypto = require("crypto");

const config = require("./lib/config");
const contextPack = require("./lib/contextPack");
const databricks = require("./lib/databricks");
const lmstudio = require("./lib/lmstudio");
const embeddings = require("./lib/embeddings");
const agent = require("./lib/agent");
const { CancelledError, isCancelled } = require("./lib/http");

const PORT = process.env.PORT || 4177;
const app = express();

// Anti-DNS-rebinding: this server holds the Databricks PAT and has no auth, so
// it must only ever answer requests addressed to loopback. A malicious page
// that rebinds a hostname to 127.0.0.1 would otherwise reach the API
// same-origin and could repoint databricksHost to exfiltrate the token. Reject
// any Host that isn't localhost/127.0.0.1 (optionally with our port).
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`, `localhost:${PORT}`,
  "127.0.0.1", "localhost"
]);
app.use((req, res, next) => {
  const host = (req.headers.host || "").toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    return res.status(403).json({ error: "Forbidden host" });
  }
  next();
});

app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

// In-memory conversation state: id -> history entries (see historyEntry in
// lib/prompt.js). Capped so a long-lived process can't grow it without bound;
// oldest conversations are evicted first.
const conversations = new Map();
const MAX_CONVERSATIONS = 200;
// Turns kept per conversation. How many of these reach the model is decided per
// call by token budget, oldest left out first — this is only the outer bound.
const MAX_TURNS_KEPT = 20;

/** One concise line per finished turn — inference speed for admins watching the
 *  terminal (the durable record; the UI Diagnostics panel is session-scoped). */
function logTurnMetrics(stats) {
  if (!stats) return;
  const rate = stats.genTokPerSec != null ? `${stats.genTokPerSec} tok/s` : "n/a";
  console.log(
    `[turn] model=${stats.model} gen=${stats.genTokens}tok/${stats.genSeconds}s=${rate} ` +
    `prompt=${stats.promptTokens}tok calls=${stats.llmCalls} wall=${stats.wallSeconds}s ctx=${stats.numCtx}(${stats.contextSource})`
  );
}

function rememberConversation(convId, history) {
  conversations.delete(convId);          // re-insert so this id becomes newest (LRU-ish)
  conversations.set(convId, history);
  while (conversations.size > MAX_CONVERSATIONS) {
    conversations.delete(conversations.keys().next().value); // drop oldest
  }
}

/* -------------------------------------------------------------------- chat */

app.post("/api/chat", async (req, res) => {
  const { message, conversationId } = req.body || {};
  if (!message?.trim()) return res.status(400).json({ error: "Empty message" });

  const convId = conversationId || crypto.randomUUID();

  // Stream the turn as newline-delimited JSON so the UI can render tokens live.
  // Every line is one event; the terminal line is { type: "done" | "error" }.
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no"); // don't let a proxy buffer the stream
  const send = (obj) => {
    if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(obj) + "\n");
  };

  // If the browser goes away (tab closed, page reloaded), stop the model and
  // cancel any running query instead of finishing a turn nobody will see.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort(new CancelledError("Client disconnected"));
  });

  send({ type: "meta", conversationId: convId });

  try {
    const cfg = config.load();
    const pack = contextPack.load();
    const history = conversations.get(convId) || [];

    if (!pack.tables.length) {
      send({
        type: "done",
        conversationId: convId,
        kind: "text",
        text: "The context pack has no tables yet. Open Context Pack and sync a schema from Databricks (or add tables manually) so I know what data exists."
      });
      return res.end();
    }

    const turn = await agent.runTurn({ cfg, pack, question: message.trim(), history, onEvent: send, signal: abort.signal });

    // Remember the turn so follow-ups work: successful SQL ("now break that out
    // by month") and clarifying questions (so a reply like "T1" has context).
    const entry = agent.historyEntry(message.trim(), turn);
    if (entry) {
      history.push(entry);
      rememberConversation(convId, history.slice(-MAX_TURNS_KEPT));
    }

    logTurnMetrics(turn.stats);
    send({ type: "done", conversationId: convId, ...turn });
  } catch (e) {
    if (isCancelled(e) || abort.signal.aborted) {
      console.log("[turn] cancelled — client disconnected");
    } else {
      send({ type: "error", conversationId: convId, error: e.message });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

app.post("/api/chat/reset", (req, res) => {
  const { conversationId } = req.body || {};
  if (conversationId) conversations.delete(conversationId);
  res.json({ ok: true });
});

/* -------------------------------------------------------------- context pack */

app.get("/api/pack", (_req, res) => res.json(contextPack.load()));

app.put("/api/pack", (req, res) => {
  try {
    res.json(contextPack.save(req.body));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/pack/export", (_req, res) => {
  const pack = contextPack.load();
  res.setHeader("Content-Disposition", `attachment; filename="context-pack-v${pack.version}.json"`);
  res.json(pack);
});

app.post("/api/pack/sync-tables", async (req, res) => {
  const { catalog, schema, tables } = req.body || {};
  if (!catalog || !schema) return res.status(400).json({ error: "catalog and schema are required" });
  try {
    const cfg = config.load();
    const synced = await databricks.fetchSchemaMetadata(cfg, catalog, schema, tables);
    if (!synced.length) {
      return res.status(404).json({ error: `No tables found in ${catalog}.${schema}. Check the names and your permissions.` });
    }
    const merged = contextPack.mergeSyncedTables(contextPack.load(), synced);
    res.json({ pack: contextPack.save(merged), syncedCount: synced.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* Warm the embedding index for the current pack. Only entries whose text
   changed are re-embedded, so this is cheap to click repeatedly. Plain JSON is
   fine at pack sizes in the low hundreds; past that, switch to the NDJSON
   progress pattern /api/chat uses. */
app.post("/api/pack/reindex", async (_req, res) => {
  const startedAt = Date.now();
  try {
    const cfg = config.load();
    const pack = contextPack.load();
    const { embedded, cached, pruned, model, dim } = await embeddings.ensureIndex({ cfg, pack });
    res.json({ embedded, cached, pruned, model, dim, ms: Date.now() - startedAt });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ------------------------------------------------------- settings + health */

app.get("/api/settings", (_req, res) => res.json(config.publicView(config.load())));

// Numeric settings and the smallest value that still makes sense.
const NUMERIC_SETTINGS = {
  maxTables: 1, maxExamples: 0, maxRetries: 0, rowLimit: 1,
  numCtx: 2048, llmTimeoutSec: 10, queryTimeoutSec: 10
};

const SETTINGS_KEYS = [
  "databricksHost", "databricksToken", "warehouseId",
  "lmStudioUrl", "chatModel", "embeddingModel", "retrievalMode",
  ...Object.keys(NUMERIC_SETTINGS)
];

const RETRIEVAL_MODES = ["hybrid", "lexical", "embedding"];

app.put("/api/settings", (req, res) => {
  const body = req.body || {};
  // Whitelist known keys only — never let the client write arbitrary config.
  const patch = {};
  for (const key of SETTINGS_KEYS) {
    if (body[key] !== undefined) patch[key] = body[key];
  }
  // Coerce the numeric settings and reject junk rather than persisting a string.
  for (const [key, min] of Object.entries(NUMERIC_SETTINGS)) {
    if (patch[key] !== undefined) {
      const n = Number(patch[key]);
      if (!Number.isFinite(n) || n < min) return res.status(400).json({ error: `${key} must be a number ≥ ${min}` });
      patch[key] = Math.floor(n);
    }
  }
  if (patch.lmStudioUrl !== undefined && !/^https?:\/\/\S+$/i.test(String(patch.lmStudioUrl))) {
    return res.status(400).json({ error: "LM Studio URL must start with http:// or https://" });
  }
  if (patch.retrievalMode !== undefined && !RETRIEVAL_MODES.includes(patch.retrievalMode)) {
    return res.status(400).json({ error: `retrievalMode must be one of ${RETRIEVAL_MODES.join(", ")}` });
  }
  // Don't overwrite the stored token with the masked value round-tripped from the UI
  if (!patch.databricksToken || patch.databricksToken.startsWith("••••")) delete patch.databricksToken;
  res.json(config.publicView(config.save(patch)));
});

app.get("/api/health", async (_req, res) => {
  const cfg = config.load();
  const [db, llm] = await Promise.all([databricks.health(cfg), lmstudio.health(cfg)]);
  res.json({ databricks: db, llm });
});

/* List the models downloaded in LM Studio so Settings can offer dropdowns:
   [{ id, type: "llm"|"embeddings", loaded, contextLength, maxContextLength }].
   Optional ?url= previews a server the user has typed but not yet saved. */
app.get("/api/models", async (req, res) => {
  const cfg = config.load();
  if (req.query.url) {
    if (!/^https?:\/\//i.test(String(req.query.url))) {
      return res.status(400).json({ ok: false, models: [], error: "URL must start with http:// or https://" });
    }
    cfg.lmStudioUrl = String(req.query.url);
  }
  try {
    const models = await lmstudio.listModels(cfg);
    res.json({ ok: true, models });
  } catch (e) {
    res.json({ ok: false, models: [], error: e.message });
  }
});

/* Preview the exact prompt the agent would build for a question, plus the
   retrieval mode and per-candidate scores (data team debugging aid) */
app.post("/api/prompt-preview", async (req, res) => {
  const { question } = req.body || {};
  try {
    // Sized like a real turn: for the context the loaded model has.
    const saved = config.load();
    const cfg = await agent.resolveTurnConfig(saved).catch(() => saved);
    const built = await agent.buildSystemPrompt({
      cfg,
      pack: contextPack.load(),
      question: question || ""
    });
    res.json(built);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  genie-local running → http://127.0.0.1:${PORT}\n`);
});
