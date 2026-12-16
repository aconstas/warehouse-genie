/** Minimal Ollama client. */

const { TimeoutError, childController, abortReason, fetchText } = require("./http");

const THINK_BLOCK = /<think>[\s\S]*?<\/think>/g;

const DEFAULT_NUM_CTX = 8192;
const DEFAULT_LLM_TIMEOUT_SEC = 300;
const EMBED_TIMEOUT_MS = 120_000;   // first call may load the embedding model
const PROBE_TIMEOUT_MS = 5_000;     // health check / model list

const baseUrl = (cfg) => cfg.ollamaUrl.replace(/\/+$/, "");

function unreachable(cfg) {
  return new Error(`Could not reach Ollama at ${cfg.ollamaUrl} — is it running? (ollama serve)`);
}

/**
 * Streaming chat. Ollama returns one JSON object per line; we forward each
 * content delta to onToken(text) as it arrives and resolve to the full
 * (think-stripped) content once the stream ends. Pass onToken = null to consume
 * the stream without live output (see chat()).
 *
 * onStats(metrics) fires once with the final chunk's timing/token counts
 * (durations in nanoseconds) so callers can report inference speed.
 *
 * The timeout is an idle timeout: it resets on every chunk, because a slow CPU
 * can legitimately stream for minutes, but Ollama going silent for
 * cfg.llmTimeoutSec (loading a model too big for the machine, a wedged runner)
 * should end the turn. Aborting `signal` (the user left) stops generation too —
 * Ollama cancels a request when its connection closes.
 */
async function chatStream(cfg, messages, { temperature = 0.1, onStats = null, signal = null } = {}, onToken = null) {
  const idleSec = cfg.llmTimeoutSec || DEFAULT_LLM_TIMEOUT_SEC;
  const { controller, cleanup } = childController(signal);
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new TimeoutError(
      `Ollama sent nothing for ${idleSec}s — the model may still be loading or be too large for this machine. ` +
      `If it's just slow, raise "LLM timeout" in Settings.`
    )), idleSec * 1000);
  };

  try {
    arm();
    let res;
    try {
      res = await fetch(`${baseUrl(cfg)}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model: cfg.ollamaModel,
          messages,
          stream: true,
          // Thinking output is stripped anyway; disabling it saves hundreds of
          // tokens per response — critical on CPU-only machines (~3 tok/s).
          think: false,
          keep_alive: "30m",
          // A prompt over num_ctx is trimmed (older Ollama) or rejected with
          // a 400 (newer), so the prompt builder sizes it against this number.
          options: { temperature, num_ctx: cfg.numCtx || DEFAULT_NUM_CTX }
        })
      });
    } catch (e) {
      if (controller.signal.aborted) throw abortReason(controller.signal, e);
      throw unreachable(cfg);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Ollama error ${res.status}: ${body.slice(0, 300)}`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";
    for await (const chunk of res.body) {
      arm();
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj.error) throw new Error(`Ollama error: ${obj.error}`);
        const delta = obj.message?.content || "";
        if (delta) {
          full += delta;
          // With think:false there are no <think> tokens to leak, so streaming
          // deltas straight through is safe; we still strip any complete block
          // from the final string as a belt-and-suspenders guard.
          if (onToken) onToken(delta);
        }
        if (obj.done) {
          if (onStats) onStats({
            model: obj.model,
            total_duration: obj.total_duration,
            load_duration: obj.load_duration,
            prompt_eval_count: obj.prompt_eval_count,
            prompt_eval_duration: obj.prompt_eval_duration,
            eval_count: obj.eval_count,
            eval_duration: obj.eval_duration
          });
          return full.replace(THINK_BLOCK, "").trim();
        }
      }
    }
    return full.replace(THINK_BLOCK, "").trim();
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

/**
 * Embed one string or a batch of them. Returns number[][] in input order —
 * always an array of vectors, even for a single string, so callers don't branch.
 * Used by lib/embeddings.js for both pack indexing and per-question queries.
 */
async function embed(cfg, inputs, { model, keepAlive = "30m", signal = null } = {}) {
  const input = Array.isArray(inputs) ? inputs : [inputs];
  if (!input.length) return [];
  let res;
  try {
    res = await fetchText(`${baseUrl(cfg)}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: model || cfg.embeddingModel, input, keep_alive: keepAlive })
    }, { timeoutMs: EMBED_TIMEOUT_MS, signal, timeoutMessage: "Ollama embedding request timed out" });
  } catch (e) {
    if (e.code === "TIMEOUT" || e.code === "CANCELLED") throw e;
    throw unreachable(cfg);
  }
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${res.text.slice(0, 300)}`);
  const data = JSON.parse(res.text);
  if (data.error) throw new Error(`Ollama error: ${data.error}`);
  const vectors = data.embeddings || [];
  if (vectors.length !== input.length) {
    throw new Error(`Ollama returned ${vectors.length} embeddings for ${input.length} inputs`);
  }
  return vectors;
}

/** Installed model names, as returned by /api/tags. */
async function fetchTags(cfg) {
  const res = await fetchText(`${baseUrl(cfg)}/api/tags`, {}, { timeoutMs: PROBE_TIMEOUT_MS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (JSON.parse(res.text).models || []).map((m) => m.name);
}

/** List installed model names (sorted). Throws if Ollama is unreachable so the
 *  caller can tell "no models" apart from "can't connect". */
async function listModels(cfg) {
  return (await fetchTags(cfg)).sort((a, b) => a.localeCompare(b));
}

async function health(cfg) {
  let models;
  try {
    models = await fetchTags(cfg);
  } catch (e) {
    return { ok: false, detail: /^HTTP/.test(e.message) ? e.message : "Ollama not reachable — is it running?" };
  }
  const installed = (want) => Boolean(want) && models.some((m) => m === want || m.startsWith(want + ":"));
  const hasModel = installed(cfg.ollamaModel);
  // Without this, a user who never ran `ollama pull nomic-embed-text` gets
  // lexical-only retrieval forever with nothing in the UI saying why.
  const hasEmbedModel = installed(cfg.embeddingModel);
  return {
    ok: true,
    detail: hasModel ? cfg.ollamaModel : `${cfg.ollamaModel} not pulled (${models.length} models available)`,
    modelReady: hasModel,
    embeddingModel: cfg.embeddingModel,
    embeddingModelReady: hasEmbedModel,
    models
  };
}

module.exports = { chat, chatStream, embed, health, listModels, DEFAULT_NUM_CTX };
