const fs = require("fs");
const path = require("path");

const PACK_PATH = path.join(__dirname, "..", "context-pack.json");

const EMPTY_PACK = {
  name: "Untitled context pack",
  version: 1,
  updated_at: null,
  instructions: "",
  tables: [],        // { full_name, description, synonyms: [], columns: [{name,type,comment}] }
  relationships: [], // { description }  e.g. "sales.deal_id joins to crm.deals.id"
  examples: []       // { question, sql, notes }
};

function readRaw() {
  let raw;
  try {
    raw = fs.readFileSync(PACK_PATH, "utf8");
  } catch (_) {
    return null; // first run — no pack file yet
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    // The pack is the team's curated asset. If the file is corrupt (e.g. crash
    // mid-write), fail loudly rather than silently returning an empty pack that
    // the next save would overwrite.
    throw new Error(`context-pack.json is present but not valid JSON (${e.message}). Refusing to continue so it isn't overwritten — fix or delete ${PACK_PATH}.`);
  }
}

function load() {
  const raw = readRaw();
  if (raw === null) return structuredClone(EMPTY_PACK);
  try {
    return { ...EMPTY_PACK, ...normalizePack(raw) };
  } catch (e) {
    throw new Error(`${e.message} — in ${PACK_PATH}. Fix the file or import a valid pack.`);
  }
}

function save(pack) {
  const validated = normalizePack(pack);
  // Read the stored version without validating the stored pack, so importing a
  // good pack can replace a broken file.
  let currentVersion = 0;
  try {
    currentVersion = Number(readRaw()?.version) || 0;
  } catch (_) { /* unreadable file: start the count again */ }
  const next = {
    ...EMPTY_PACK,
    ...validated,
    version: currentVersion + 1,
    updated_at: new Date().toISOString()
  };
  writeFileAtomic(PACK_PATH, JSON.stringify(next, null, 2));
  return next;
}

/* ------------------------------------------------------------- validation */

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Check a pack's full shape and fill optional fields with defaults, so the
 * agent can rely on e.g. every table having a columns array. Imports, saves and
 * loads all pass through here. Unknown keys are kept, for forward compatibility.
 * Throws one Error listing the first few problems, each with its path.
 */
function normalizePack(input) {
  if (!isObject(input)) throw new Error("Invalid context pack: it must be a JSON object.");
  const errors = [];

  const str = (v, where, { required = false } = {}) => {
    if (v === undefined || v === null) {
      if (required) errors.push(`${where} is required`);
      return "";
    }
    if (typeof v !== "string") { errors.push(`${where} must be text`); return ""; }
    if (required && !v.trim()) errors.push(`${where} must not be empty`);
    return v;
  };
  const list = (v, where) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) { errors.push(`${where} must be a list`); return []; }
    return v;
  };
  const objects = (v, where, each) => list(v, where).map((item, i) => {
    if (!isObject(item)) { errors.push(`${where}[${i}] must be an object`); return null; }
    return each(item, `${where}[${i}]`);
  }).filter(Boolean);

  const tables = objects(input.tables, "tables", (t, at) => {
    const where = typeof t.full_name === "string" && t.full_name ? `${at} (${t.full_name})` : at;
    let synonyms = t.synonyms;
    if (typeof synonyms === "string") synonyms = synonyms.split(",");
    synonyms = list(synonyms, `${where}.synonyms`)
      .filter((s) => {
        if (typeof s === "string") return true;
        errors.push(`${where}.synonyms must contain only text`);
        return false;
      })
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      ...t,
      full_name: str(t.full_name, `${where}.full_name`, { required: true }).trim(),
      description: str(t.description, `${where}.description`),
      synonyms,
      columns: objects(t.columns, `${where}.columns`, (c, cat) => ({
        ...c,
        name: str(c.name, `${cat}.name`, { required: true }),
        type: str(c.type, `${cat}.type`),
        comment: str(c.comment, `${cat}.comment`)
      }))
    };
  });

  const seen = new Set();
  for (const t of tables) {
    const key = t.full_name.toLowerCase();
    if (key && seen.has(key)) errors.push(`table ${t.full_name} appears more than once`);
    seen.add(key);
  }

  const relationships = objects(input.relationships, "relationships", (r, at) => ({
    ...r,
    description: str(r.description, `${at}.description`)
  }));

  const examples = objects(input.examples, "examples", (ex, at) => ({
    ...ex,
    question: str(ex.question, `${at}.question`, { required: true }),
    sql: str(ex.sql, `${at}.sql`, { required: true }),
    notes: str(ex.notes, `${at}.notes`)
  }));

  const name = str(input.name, "name").trim() || EMPTY_PACK.name;
  const instructions = str(input.instructions, "instructions");

  if (errors.length) {
    const shown = errors.slice(0, 5).join("; ");
    const more = errors.length > 5 ? ` (and ${errors.length - 5} more)` : "";
    throw new Error(`Invalid context pack: ${shown}${more}`);
  }
  return { ...input, name, instructions, tables, relationships, examples };
}

/** Write via a temp file + rename so a crash can't leave a half-written file. */
function writeFileAtomic(filePath, contents) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, filePath);
}

/**
 * Merge tables pulled from Databricks into the pack.
 * Fresh column metadata wins; human-written descriptions and synonyms are preserved.
 */
function mergeSyncedTables(pack, syncedTables) {
  const existing = new Map(pack.tables.map((t) => [t.full_name, t]));
  for (const synced of syncedTables) {
    const prior = existing.get(synced.full_name);
    existing.set(synced.full_name, {
      full_name: synced.full_name,
      description: prior?.description || synced.description || "",
      synonyms: prior?.synonyms || [],
      columns: synced.columns.map((col) => {
        const priorCol = prior?.columns?.find((c) => c.name === col.name);
        return { ...col, comment: col.comment || priorCol?.comment || "" };
      })
    });
  }
  return { ...pack, tables: [...existing.values()] };
}

module.exports = { load, save, normalizePack, mergeSyncedTables, PACK_PATH };
