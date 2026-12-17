const fs = require("fs");
const path = require("path");

const CONFIG_PATH = path.join(__dirname, "..", "config.json");

// Bundled with LM Studio.
const DEFAULT_EMBEDDING_MODEL = "text-embedding-nomic-embed-text-v1.5";

// Settings from the Ollama version of this app that mean nothing to LM Studio.
const RETIRED_KEYS = ["ollamaUrl", "ollamaModel"];
const OLLAMA_EMBEDDING_NAMES = /^nomic-embed-text(:.*)?$/;

const DEFAULTS = {
  databricksHost: "",       // e.g. https://dbc-xxxx.cloud.databricks.com
  databricksToken: "",      // PAT — stored locally only
  warehouseId: "",          // SQL warehouse id
  lmStudioUrl: "http://127.0.0.1:1234", // LM Studio's local server (Developer tab)
  chatModel: "",                       // empty = whichever model LM Studio has loaded
  embeddingModel: DEFAULT_EMBEDDING_MODEL,
  retrievalMode: "hybrid",             // hybrid | lexical | embedding
  maxTables: 8,                        // tables injected into the system prompt
  maxExamples: 4,                      // example (question, SQL) pairs injected
  maxRetries: 2,
  rowLimit: 1000,                      // rows fetched per query; the prompt asks the model for the same LIMIT
  numCtx: 8192,                        // context length to assume when LM Studio doesn't report the loaded one
  llmTimeoutSec: 300,                  // give up if LM Studio sends nothing for this long
  queryTimeoutSec: 180                 // cancel a warehouse query after this long (includes cold start)
};

function load() {
  let fileCfg = {};
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (_) { /* first run — no config file yet */ }
  if (raw !== undefined) {
    try {
      fileCfg = JSON.parse(raw);
    } catch (e) {
      // The file exists but is corrupt (e.g. crash mid-write). Fail loudly
      // instead of silently reverting to defaults and letting the next save
      // clobber recoverable data.
      throw new Error(`config.json is present but not valid JSON (${e.message}). Refusing to continue so it isn't overwritten — fix or delete ${CONFIG_PATH}.`);
    }
  }
  const cfg = { ...DEFAULTS, ...fileCfg };
  // A config.json from the Ollama version: drop its keys (the next save removes
  // them from the file) and move Ollama's embedding model name to LM Studio's.
  for (const key of RETIRED_KEYS) delete cfg[key];
  if (OLLAMA_EMBEDDING_NAMES.test(cfg.embeddingModel || "")) cfg.embeddingModel = DEFAULT_EMBEDDING_MODEL;
  // Env overrides (useful for Electron packaging / CI)
  if (process.env.DATABRICKS_HOST) cfg.databricksHost = process.env.DATABRICKS_HOST;
  if (process.env.DATABRICKS_TOKEN) cfg.databricksToken = process.env.DATABRICKS_TOKEN;
  if (process.env.DATABRICKS_WAREHOUSE_ID) cfg.warehouseId = process.env.DATABRICKS_WAREHOUSE_ID;
  if (process.env.LM_STUDIO_URL) cfg.lmStudioUrl = process.env.LM_STUDIO_URL;
  if (process.env.LM_STUDIO_MODEL) cfg.chatModel = process.env.LM_STUDIO_MODEL;
  if (process.env.EMBEDDING_MODEL) cfg.embeddingModel = process.env.EMBEDDING_MODEL;
  return cfg;
}

function save(partial) {
  const current = load();
  const next = { ...current, ...partial };
  writeFileAtomic(CONFIG_PATH, JSON.stringify(next, null, 2));
  return next;
}

/** Write via a temp file + rename so a crash can't leave a half-written file. */
function writeFileAtomic(filePath, contents) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, filePath);
}

/** Redact secrets before sending config to the UI. */
function publicView(cfg) {
  return {
    ...cfg,
    databricksToken: cfg.databricksToken ? `••••${cfg.databricksToken.slice(-4)}` : "",
    hasToken: Boolean(cfg.databricksToken)
  };
}

module.exports = { load, save, publicView, DEFAULT_EMBEDDING_MODEL };
