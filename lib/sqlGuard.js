/**
 * Read-only statement guard.
 *
 * The model's SQL is checked before it runs: only read statements (SELECT /
 * WITH / SHOW / DESCRIBE / EXPLAIN) go through. This is a convenience layer, not
 * governance — the real control is a Databricks principal that can only read.
 *
 * Why a lexer and not regexes: a mutation keyword must be found wherever Spark
 * will see it as code, and ignored where Spark sees a literal or comment. Any
 * disagreement between this scanner and Spark about where a string or comment
 * ends is a bypass — e.g. Spark honours backslash escapes, so `'\''` is one
 * complete literal; a scanner that only knows `''` doubling would think the
 * literal runs on and would hide the `DELETE` that follows it.
 *
 * Spark's lexing also depends on things we can't see from here (whether nested
 * block comments are supported, spark.sql.parser.escapedStringLiterals). So the
 * statement is scanned under every plausible interpretation, and it is blocked
 * if ANY interpretation exposes a forbidden word. Over-blocking is the safe
 * failure; the cost is a rare false positive on a literal such as
 * 'don\'t delete', which the model can rephrase.
 */

// Statement keywords that never belong in a read query outside a literal.
// Words that double as common column names or functions (comment, set,
// replace, use, get, copy, refresh, …) are deliberately absent.
const MUTATION_KEYWORDS = new Set([
  "insert", "update", "delete", "merge", "upsert",
  "create", "drop", "alter", "truncate", "grant", "revoke"
]);

const ALLOWED_FIRST_WORDS = new Set(["select", "with", "show", "describe", "desc", "explain"]);

// Functions with side effects outside the warehouse (outbound HTTP, arbitrary
// JVM calls). Read-only in the SQL sense, but not something a generated
// question-answering query should ever call.
const FORBIDDEN_FUNCTIONS = new Set(["http_request", "reflect", "try_reflect", "java_method"]);

/**
 * Interpretations to scan under. The strict ones follow Databricks' defaults
 * (backslash escapes on, raw r'...' literals understood) and must lex cleanly.
 * The loose ones exist only to expose text that a runtime without raw literals
 * or without backslash escapes would treat as code, so their unterminated-
 * literal errors are not fatal — what they expose is still checked.
 */
const VARIANTS = [];
for (const nestedComments of [true, false]) {
  VARIANTS.push({ backslashEscapes: true, rawStrings: true, nestedComments, strict: true });
  VARIANTS.push({ backslashEscapes: true, rawStrings: false, nestedComments, strict: false });
  VARIANTS.push({ backslashEscapes: false, rawStrings: false, nestedComments, strict: false });
}

const IDENT_CHAR = /[A-Za-z0-9_]/;

/**
 * Replace comments and literals with spaces, leaving only code.
 * Returns { code, error } — error is set when a literal or comment never
 * closes; `code` then holds everything scanned up to that point.
 */
function scan(sql, { backslashEscapes = true, rawStrings = true, nestedComments = true } = {}) {
  const s = String(sql ?? "");
  const n = s.length;
  let out = "";
  let i = 0;

  while (i < n) {
    const c = s[i];
    const d = s[i + 1];

    // -- line comment
    if (c === "-" && d === "-") {
      const nl = s.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      out += " ";
      continue;
    }

    // /* block comment */ (optionally nested)
    if (c === "/" && d === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (s[i] === "*" && s[i + 1] === "/") { depth -= 1; i += 2; }
        else if (nestedComments && s[i] === "/" && s[i + 1] === "*") { depth += 1; i += 2; }
        else i += 1;
      }
      if (depth > 0) return { code: out, error: "unterminated comment" };
      out += " ";
      continue;
    }

    // 'string' or "string" (Spark treats double quotes as a string literal by default)
    if (c === "'" || c === '"') {
      // r'...' / R"..." raw literal: backslash is not an escape. The r must be a
      // standalone prefix, not the tail of an identifier like `color'`.
      const raw = rawStrings && /[rR]/.test(s[i - 1] || "") && !IDENT_CHAR.test(s[i - 2] || "");
      const escapes = backslashEscapes && !raw;
      i += 1;
      let closed = false;
      while (i < n) {
        if (escapes && s[i] === "\\") { i += 2; continue; }
        if (s[i] === c) { i += 1; closed = true; break; }
        i += 1;
      }
      if (!closed) return { code: out, error: "unterminated string literal" };
      out += " ";
      continue;
    }

    // `quoted identifier` (`` doubles as an escaped backtick)
    if (c === "`") {
      i += 1;
      let closed = false;
      while (i < n) {
        if (s[i] === "`") {
          if (s[i + 1] === "`") { i += 2; continue; }
          i += 1; closed = true; break;
        }
        i += 1;
      }
      if (!closed) return { code: out, error: "unterminated quoted identifier" };
      out += " ";
      continue;
    }

    out += c;
    i += 1;
  }
  return { code: out, error: null };
}

/** Problems visible in one interpretation's code text, or null. */
function inspectCode(code) {
  const lower = code.toLowerCase();

  for (const word of lower.match(/[a-z_][a-z0-9_]*/g) || []) {
    if (MUTATION_KEYWORDS.has(word)) return `it contains ${word.toUpperCase()}`;
  }

  for (const m of lower.matchAll(/([a-z_][a-z0-9_]*)\s*\(/g)) {
    if (FORBIDDEN_FUNCTIONS.has(m[1])) return `it calls ${m[1]}()`;
  }

  // One statement only; a single trailing semicolon is fine.
  const semi = lower.indexOf(";");
  if (semi !== -1 && lower.slice(semi + 1).replace(/;/g, "").trim()) {
    return "it contains more than one statement";
  }
  return null;
}

/**
 * Decide whether a statement may run.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function checkReadOnly(sql) {
  if (!String(sql ?? "").trim()) return { ok: false, reason: "the statement is empty" };

  for (const variant of VARIANTS) {
    const { code, error } = scan(sql, variant);
    if (error && variant.strict) return { ok: false, reason: `it has an ${error}` };

    if (variant.strict) {
      // Leading parentheses are fine: (SELECT …) UNION (SELECT …)
      const first = code.trim().match(/^[(\s]*([A-Za-z_]+)/)?.[1]?.toLowerCase();
      if (!first) return { ok: false, reason: "it doesn't start with a statement keyword" };
      if (!ALLOWED_FIRST_WORDS.has(first)) {
        return { ok: false, reason: `it starts with ${first.toUpperCase()}, not SELECT/WITH/SHOW/DESCRIBE/EXPLAIN` };
      }
    }

    const problem = inspectCode(code);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true };
}

function isReadOnly(sql) {
  return checkReadOnly(sql).ok;
}

module.exports = { checkReadOnly, isReadOnly, scan, MUTATION_KEYWORDS, FORBIDDEN_FUNCTIONS };
