/**
 * Minimal LM Studio client.
 *
 * Chat and embeddings go through LM Studio's OpenAI-compatible API
 * (/v1/chat/completions, /v1/embeddings). The model list comes from LM
 * Studio's own REST API where available, because that is the only place that
 * says which models are loaded and with what context length.
 *
 * Unlike Ollama, LM Studio fixes a model's context length when the model is
 * loaded; a request cannot change it. So the prompt builder needs to know the
 * loaded length (see resolveChatModel) rather than ask for one.
 */

const { TimeoutError, childController, abortReason, fetchText } = require("./http");

const THINK_BLOCK = /<think>[\s\S]*?<\/think>/g;

const DEFAULT_NUM_CTX = 8192;       // used when LM Studio doesn't report the loaded length
const DEFAULT_LLM_TIMEOUT_SEC = 300;
const EMBED_TIMEOUT_MS = 120_000;   // first call may load the embedding model
const PROBE_TIMEOUT_MS = 5_000;     // health check / model list

const baseUrl = (cfg) => String(cfg.lmStudioUrl || "").replace(/\/+$/, "");

function unreachable(cfg) {
  return new Error(`Could not reach LM Studio at ${cfg.lmStudioUrl} — is its local server running? (Developer tab → Start server, or: lms server start)`);
}

/** The message out of an error body: {"error":"…"}, {"error":{"message":"…"}} or plain text. */
function errorText(body) {
  let parsed;
  try { parsed = typeof body === "string" ? JSON.parse(body) : body; } catch { return String(body || "").slice(0, 300); }
  const err = parsed?.error ?? parsed;
  if (typeof err === "string") return err.slice(0, 300);
  if (err && typeof err.message === "string") return err.message.slice(0, 300);
  return JSON.stringify(err).slice(0, 300);
}

/* ------------------------------------------------- context length learning */

/** The length LM Studio says a model is loaded with, when it rejects a prompt:
 *  "…the model is loaded with context length of only 4096 tokens…". */
function contextLengthFromError(message) {
  const m = String(message || "").match(/context length of only (\d+)/i) ||
            String(message || "").match(/maximum context length is (\d+)/i);
  return m ? Number(m[1]) : null;
}

// What an overflow error taught us, per server and model, for when the model
// list doesn't report the loaded length. The list wins whenever it does, so a
// model reloaded with a bigger context is picked up on the next turn.
const learned = new Map();
const learnedKey = (cfg, model) => `${baseUrl(cfg)}|${model || ""}`;

function rememberContextLength(cfg, model, n) {
  if (Number.isFinite(n) && n > 0) learned.set(learnedKey(cfg, model), n);
}

/* ------------------------------------------------------------------- chat */

/** The text a live view should show so far: no reasoning, no leading blank
 *  lines (an empty think block leaves some). An unclosed <think> hides
 *  everything after it, and a tag still arriving is held back. */
function visibleText(text) {
  let out = text.replace(THINK_BLOCK, "").replace(/^\s+/, "");
  const open = out.indexOf("<think>");
  if (open >= 0) out = out.slice(0, open);
  for (let k = Math.min(6, out.length); k > 0; k--) {
    if ("<think>".startsWith(out.slice(-k))) { out = out.slice(0, -k); break; }
  }
  return out;
}

/** The final answer: reasoning blocks removed, including one whose opening
 *  tag came from the chat template rather than the model. */
function finalText(text) {
  let out = text.replace(THINK_BLOCK, "");
  const close = out.lastIndexOf("</think>");
  if (close >= 0) out = out.slice(close + "</think>".length);
  return out.trim();
}

/**
 * Qwen3 thinks before every answer unless told not to, which costs hundreds of
 * tokens per call — minutes on a CPU. Its documented switch is "/no_think" in
 * the user turn. Other reasoning models: pick a non-thinking variant.
 */
function withThinkingOff(model, messages) {
  if (!/qwen3/i.test(model || "") || /thinking/i.test(model)) return messages;
  const out = messages.map((m) => ({ ...m }));
  const last = out.findLastIndex((m) => m.role === "user");
  if (last >= 0) out[last].content = `${out[last].content}\n/no_think`;
  return out;
}

/**
 * Streaming chat over Server-Sent Events. Each content delta goes to
 * onToken(text) as it arrives (reasoning is not forwarded); resolves to the
 * full content once the stream ends. Pass onToken = null to consume the stream
 * without live output (see chat()).
 *
 * onStats(metrics) fires once at the end with
 *   { model, promptTokens, genTokens, firstTokenMs, genMs, totalMs }
 * — token counts from the usage block when LM Studio sends one, else the
 * number of streamed chunks as an estimate of generated tokens.
 *
 * The timeout is an idle timeout: it resets on every chunk, because a slow CPU
 * can legitimately stream for minutes, but LM Studio going silent for
 * cfg.llmTimeoutSec (loading a model too big for the machine, a stuck
 * runtime) should end the turn. Aborting `signal` (the user left) stops
 * generation too — LM Studio stops when the connection closes.
 *
 * A prompt that is too long for the loaded context rejects with an error whose
 * `contextLength` is the loaded length when LM Studio said what it was.
 */
async function chatStream(cfg, messages, { temperature = 0.1, onStats = null, signal = null } = {}, onToken = null) {
  const idleSec = cfg.llmTimeoutSec || DEFAULT_LLM_TIMEOUT_SEC;
  const { controller, cleanup } = childController(signal);
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new TimeoutError(
      `LM Studio sent nothing for ${idleSec}s — the model may still be loading or be too large for this machine. ` +
      `If it's just slow, raise "LLM timeout" in Settings.`
    )), idleSec * 1000);
  };
  const model = cfg.chatModel || "";
  const startedAt = Date.now();

  const fail = (message) => {
    const err = new Error(message);
    const n = contextLengthFromError(message);
    if (n) {
      err.contextLength = n;
      rememberContextLength(cfg, model, n);
    }
    return err;
  };

  try {
    arm();
    let res;
    try {
      res = await fetch(`${baseUrl(cfg)}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          // Empty = whichever model LM Studio has loaded.
          ...(model ? { model } : {}),
          messages: withThinkingOff(model, messages),
          temperature,
          stream: true,
          stream_options: { include_usage: true }
        })
      });
    } catch (e) {
      if (controller.signal.aborted) throw abortReason(controller.signal, e);
      throw unreachable(cfg);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw fail(`LM Studio error ${res.status}: ${errorText(body)}`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";
    let sent = "";
    let usage = null;
    let servedModel = model;
    let chunks = 0;
    let firstAt = null;

    const handle = (data) => {
      let obj;
      try { obj = JSON.parse(data); } catch { return; }
      if (obj.error) throw fail(`LM Studio error: ${errorText(obj)}`);
      if (obj.model) servedModel = obj.model;
      if (obj.usage) usage = obj.usage;
      const delta = obj.choices?.[0]?.delta || {};
      const reasoning = delta.reasoning_content || delta.reasoning || "";
      if (!delta.content && !reasoning) return;
      firstAt ??= Date.now();
      chunks += 1;
      if (!delta.content) return;
      full += delta.content;
      if (onToken) {
        const visible = visibleText(full);
        if (visible.length > sent.length && visible.startsWith(sent)) {
          onToken(visible.slice(sent.length));
          sent = visible;
        }
      }
    };

    let done = false;
    for await (const chunk of res.body) {
      arm();
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while (!done && (nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // blank separators, comments, event: lines
        const data = line.slice(5).trim();
        if (data === "[DONE]") done = true;
        else handle(data);
      }
      if (done) break;
    }
    if (!done && buffer.trim().startsWith("data:")) {
      const data = buffer.trim().slice(5).trim();
      if (data !== "[DONE]") handle(data);
    }

    const endedAt = Date.now();
    if (onStats) onStats({
      model: servedModel,
      promptTokens: usage?.prompt_tokens ?? 0,
      genTokens: usage?.completion_tokens ?? chunks,
      firstTokenMs: firstAt ? firstAt - startedAt : endedAt - startedAt,
      genMs: firstAt ? endedAt - firstAt : 0,
      totalMs: endedAt - startedAt
    });
    return finalText(full);
  } catch (e) {
    if (controller.signal.aborted) throw abortReason(controller.signal, e);
    throw e;
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

/** Non-streaming convenience: run the stream to completion and return the text. */
async function chat(cfg, messages, opts = {}) {
  return chatStream(cfg, messages, opts, null);
}

/* -------------------------------------------------------------- embeddings */

/**
 * Embed one string or a batch of them. Returns number[][] in input order —
 * always an array of vectors, even for a single string, so callers don't branch.
 * Used by lib/embeddings.js for both pack indexing and per-question queries.
 */
async function embed(cfg, inputs, { model, signal = null } = {}) {
  const input = Array.isArray(inputs) ? inputs : [inputs];
  if (!input.length) return [];
  let res;
  try {
    res = await fetchText(`${baseUrl(cfg)}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: model || cfg.embeddingModel, input })
    }, { timeoutMs: EMBED_TIMEOUT_MS, signal, timeoutMessage: "LM Studio embedding request timed out" });
  } catch (e) {
    if (e.code === "TIMEOUT" || e.code === "CANCELLED") throw e;
    throw unreachable(cfg);
  }
  if (!res.ok) throw new Error(`LM Studio error ${res.status}: ${errorText(res.text)}`);
  const data = JSON.parse(res.text);
  if (data.error) throw new Error(`LM Studio error: ${errorText(data)}`);
  const items = Array.isArray(data.data) ? [...data.data] : [];
  items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const vectors = items.map((d) => d.embedding);
  if (vectors.length !== input.length || vectors.some((v) => !Array.isArray(v))) {
    throw new Error(`LM Studio returned ${vectors.length} embeddings for ${input.length} inputs`);
  }
  return vectors;
}

/* ------------------------------------------------------------------ models */

// LM Studio's own REST API (newest first), then the OpenAI-compatible list,
// which has ids only. Older versions lack the first ones.
const MODEL_ENDPOINTS = ["/api/v1/models", "/api/v0/models", "/v1/models"];

const finite = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/**
 * One model entry, whichever endpoint it came from:
 *   { id, type: "llm"|"embeddings", loaded: true|false|null, contextLength, maxContextLength }
 * `loaded` is null when the endpoint doesn't say; contextLength is the length
 * it is loaded with (null when not loaded or not reported).
 */
function normalizeModel(m) {
  if (!m || typeof m !== "object") return null;
  const id = m.key || m.id || m.model_key || m.modelKey || null;
  if (!id || typeof id !== "string") return null;
  const rawType = String(m.type || "").toLowerCase();
  const type = /embed/.test(rawType) || (!rawType && /embed/i.test(id)) ? "embeddings" : "llm";
  const instances = Array.isArray(m.loaded_instances) ? m.loaded_instances
    : Array.isArray(m.loadedInstances) ? m.loadedInstances : null;
  const instanceCtx = (instances || [])
    .map((i) => finite(i?.config?.context_length ?? i?.config?.contextLength ?? i?.context_length ?? i?.contextLength))
    .find(Boolean) || null;
  const contextLength = finite(m.loaded_context_length) ?? finite(m.loadedContextLength) ?? instanceCtx ?? null;
  let loaded = null;
  if (typeof m.state === "string") loaded = m.state === "loaded";
  else if (instances) loaded = instances.length > 0;
  return {
    id,
    type,
    loaded,
    contextLength: loaded === false ? null : contextLength,
    maxContextLength: finite(m.max_context_length) ?? finite(m.maxContextLength) ?? null
  };
}

function modelsIn(body) {
  const list = Array.isArray(body) ? body : body?.data || body?.models || [];
  return Array.isArray(list) ? list.map(normalizeModel).filter(Boolean) : [];
}

/**
 * Models LM Studio has downloaded (sorted by id). Throws if LM Studio is
 * unreachable so the caller can tell "no models" apart from "can't connect".
 */
async function listModels(cfg, { signal = null } = {}) {
  let lastStatus = null;
  for (const path of MODEL_ENDPOINTS) {
    let res;
    try {
      res = await fetchText(`${baseUrl(cfg)}${path}`, {}, { timeoutMs: PROBE_TIMEOUT_MS, signal, timeoutMessage: "LM Studio didn't answer" });
    } catch (e) {
      if (e.code === "TIMEOUT" || e.code === "CANCELLED") throw e;
      throw unreachable(cfg);
    }
    lastStatus = res.status;
    if (!res.ok) continue;
    let body;
    try { body = JSON.parse(res.text); } catch { continue; }
    const models = modelsIn(body);
    if (models.length) return models.sort((a, b) => a.id.localeCompare(b.id));
  }
  if (lastStatus && lastStatus >= 400) throw new Error(`LM Studio answered HTTP ${lastStatus} for its model list`);
  return [];
}

/** Find a configured id in the list. LM Studio ids sometimes carry a publisher
 *  ("qwen/qwen3-8b") and sometimes don't, depending on the endpoint. */
function findModel(models, want) {
  if (!want) return null;
  const w = want.toLowerCase();
  return models.find((m) => m.id === want) ||
    models.find((m) => m.id.toLowerCase() === w) ||
    models.find((m) => m.id.toLowerCase().endsWith("/" + w) || w.endsWith("/" + m.id.toLowerCase())) ||
    null;
}

/**
 * The chat model a turn will use and the context length it is loaded with:
 * { model, contextLength } — contextLength is null when unknown, and model is
 * "" when LM Studio should use whatever it has loaded.
 *
 * Throws when LM Studio is up and clearly has no model to answer with. When
 * the list can't be read at all, returns what it can and lets the chat call
 * report the problem.
 */
async function resolveChatModel(cfg, { signal = null } = {}) {
  let models = null;
  try {
    models = await listModels(cfg, { signal });
  } catch (e) {
    if (e.code === "CANCELLED") throw e;
  }
  const llms = (models || []).filter((m) => m.type === "llm");
  const configured = cfg.chatModel || "";
  const entry = configured ? findModel(llms, configured) : llms.find((m) => m.loaded) || null;

  if (!configured && !entry && llms.length && llms.some((m) => m.loaded === false)) {
    throw new Error("No model is loaded in LM Studio. Load one in the LM Studio app (or run: lms load <model> --context-length 16384), or choose a model in Settings.");
  }
  const model = configured ? (entry?.id || configured) : (entry?.id || "");
  const contextLength = entry?.contextLength || learned.get(learnedKey(cfg, model)) ||
    (model !== configured ? learned.get(learnedKey(cfg, configured)) : null) || null;
  return { model, contextLength };
}

async function health(cfg) {
  let models;
  try {
    models = await listModels(cfg);
  } catch (e) {
    return { ok: false, detail: e.code === "TIMEOUT" ? "LM Studio didn't answer" : /^LM Studio answered/.test(e.message) ? e.message : "LM Studio not reachable — is its server running?" };
  }
  const llms = models.filter((m) => m.type === "llm");
  const knowsLoaded = models.some((m) => m.loaded !== null);
  const chat = cfg.chatModel ? findModel(llms, cfg.chatModel) : llms.find((m) => m.loaded) || null;
  // Without this, a user without an embedding model gets lexical-only retrieval
  // forever with nothing in the UI saying why.
  const embedEntry = findModel(models.filter((m) => m.type === "embeddings"), cfg.embeddingModel) || findModel(models, cfg.embeddingModel);

  let detail;
  let modelReady;
  if (cfg.chatModel && !chat) {
    modelReady = false;
    detail = `${cfg.chatModel} not downloaded (${llms.length} models available)`;
  } else if (!chat) {
    modelReady = !knowsLoaded; // unknown: LM Studio may still have one loaded
    detail = knowsLoaded ? "No model loaded — load one in LM Studio or choose one in Settings" : "connected";
  } else {
    modelReady = true;
    const ctx = chat.contextLength;
    detail = chat.id +
      (ctx ? ` · ${ctx.toLocaleString("en-US")} ctx${ctx < 8192 ? " — small, reload with more" : ""}` : "") +
      (chat.loaded === false ? " (not loaded yet)" : "");
  }
  return {
    ok: modelReady,
    detail,
    modelReady,
    chatModel: chat?.id || cfg.chatModel || "",
    contextLength: chat?.contextLength || null,
    embeddingModel: cfg.embeddingModel,
    embeddingModelReady: Boolean(embedEntry),
    models
  };
}

module.exports = {
  chat, chatStream, embed, health, listModels, resolveChatModel, findModel,
  contextLengthFromError, rememberContextLength, normalizeModel, visibleText, finalText,
  DEFAULT_NUM_CTX
};
