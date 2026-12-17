/* Warehouse Genie — vanilla SPA. Ports to Electron by loading this same
   bundle in a BrowserWindow pointed at the local server. */

const $ = (sel, root = document) => root.querySelector(sel);
const main = $("#main");

const state = {
  route: "chat",
  chat: { messages: [], conversationId: null, busy: false, streaming: null },
  pack: null,          // saved copy
  draft: null,         // editable copy
  dirty: false,
  packTab: "tables",
  health: null,
  diagnostics: { last: null, history: [] } // per-query inference metrics (session-scoped)
};

/* ───────────────────────────────────────────── utilities */

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* Minimal, safe Markdown. The model emits a small subset (bold, italic, inline
   code, ordered/unordered lists, paragraphs) when it answers in prose. We
   ALWAYS esc() first so no model-supplied HTML survives, then wrap our own tags
   around the escaped text — never a dependency, never raw HTML injection. */
function mdInline(s) {
  // esc() first so no model HTML survives; then bold/italic, then inline code.
  // Order matters: table names in `code` contain underscores but never '*', so
  // running bold/italic before code can't corrupt them — no stashing needed.
  return esc(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function renderMarkdown(src) {
  const lines = String(src ?? "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const isOl = (l) => /^\s*\d+\.\s+/.test(l);
  const isUl = (l) => /^\s*[-*]\s+/.test(l);
  const isH = (l) => /^#{1,3}\s+/.test(l);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) { i++; continue; }

    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) { const lvl = Math.min(6, h[1].length + 3); out.push(`<h${lvl}>${mdInline(h[2])}</h${lvl}>`); i++; continue; }

    if (isOl(line)) {
      const items = [];
      while (i < lines.length && isOl(lines[i])) { items.push(`<li>${mdInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`); i++; }
      out.push(`<ol>${items.join("")}</ol>`); continue;
    }
    if (isUl(line)) {
      const items = [];
      while (i < lines.length && isUl(lines[i])) { items.push(`<li>${mdInline(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`); i++; }
      out.push(`<ul>${items.join("")}</ul>`); continue;
    }

    const buf = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !isOl(lines[i]) && !isUl(lines[i]) && !isH(lines[i])) {
      buf.push(lines[i]); i++;
    }
    out.push(`<p>${mdInline(buf.join(" "))}</p>`);
  }
  return out.join("");
}

function toast(msg, isErr = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast" + (isErr ? " err" : "");
  el.hidden = false;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.hidden = true; }, 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const SQL_KEYWORDS = /\b(select|from|where|group by|order by|having|join|left join|right join|inner join|full join|cross join|on|as|with|union all|union|limit|distinct|case|when|then|else|end|and|or|not|in|is|null|like|between|desc|asc|over|partition by|qualify|insert|update|delete|create|drop)\b/gi;
const SQL_FUNCTIONS = /\b(sum|count|avg|min|max|round|coalesce|nullif|date_trunc|add_months|current_date|current_timestamp|cast|concat|lower|upper|row_number|rank|dense_rank|lag|lead|datediff|date_add|date_sub|to_date|year|month|day)\b(?=\s*\()/gi;

function highlightSql(sql) {
  let out = esc(sql);
  const stash = [];
  out = out
    .replace(/--[^\n]*/g, (m) => `\u0000${stash.push(`<span class="sql-cm">${m}</span>`) - 1}\u0000`)
    .replace(/&#39;(?:[^&]|&(?!#39;))*?&#39;/g, (m) => `\u0000${stash.push(`<span class="sql-str">${m}</span>`) - 1}\u0000`)
    .replace(SQL_FUNCTIONS, (m) => `\u0000${stash.push(`<span class="sql-fn">${m}</span>`) - 1}\u0000`)
    .replace(SQL_KEYWORDS, (m) => `\u0000${stash.push(`<span class="sql-kw">${m}</span>`) - 1}\u0000`)
    // Lookarounds keep this pass from matching the index digits inside the
    // \u0000<i>\u0000 placeholders left by the earlier passes.
    .replace(/(?<!\u0000)\b\d+(\.\d+)?\b(?!\u0000)/g, (m) => `\u0000${stash.push(`<span class="sql-num">${m}</span>`) - 1}\u0000`);
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[+i]);
}

/* ───────────────────────────────────────────── health */

async function pollHealth() {
  try {
    state.health = await api("/api/health");
  } catch {
    state.health = null;
  }
  for (const [key, id] of [["databricks", "#health-databricks"], ["llm", "#health-llm"]]) {
    const el = $(id);
    const h = state.health?.[key];
    el.classList.toggle("ok", Boolean(h?.ok));
    el.classList.toggle("bad", h ? !h.ok : false);
    const detail = $(".health-detail", el);
    detail.textContent = h?.detail || "checking…";
    detail.title = h?.detail || "";
  }
}

/* ───────────────────────────────────────────── chat view */

const SUGGESTIONS = [
  "What was total spend by platform last month?",
  "Top 10 campaigns by conversions this quarter",
  "How did clicks trend week over week for the Meta platform?"
];

function renderChat() {
  const { messages, busy } = state.chat;
  main.innerHTML = `
    <div class="chat">
      <div class="chat-scroll" id="chat-scroll">
        <div class="chat-inner" id="chat-inner">
          ${messages.length === 0 ? emptyStateHtml() : messages.map(msgHtml).join("")}
          ${state.chat.streaming
            ? streamingCardHtml(state.chat.streaming)
            : (busy ? `<div class="msg msg-agent"><div class="thinking"><span class="dot"></span>generating & executing…</div></div>` : "")}
        </div>
      </div>
      <div class="composer">
        <div class="composer-inner">
          <div class="composer-row">
            <textarea id="composer-input" placeholder="Ask a question about your data…" rows="1"></textarea>
            <button class="btn btn-primary" id="composer-send" ${busy ? "disabled" : ""}>Ask</button>
          </div>
          <div class="composer-hint">enter to send · shift+enter for newline · follow-ups keep context${messages.length ? ` · <a href="#" id="chat-reset" style="color:var(--faint)">new conversation</a>` : ""}</div>
        </div>
      </div>
    </div>`;

  const input = $("#composer-input");
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
  $("#composer-send").addEventListener("click", sendMessage);
  $("#chat-reset")?.addEventListener("click", (e) => {
    e.preventDefault();
    api("/api/chat/reset", { method: "POST", body: { conversationId: state.chat.conversationId } }).catch(() => {});
    state.chat = { messages: [], conversationId: null, busy: false, streaming: null };
    renderChat();
  });
  document.querySelectorAll(".suggestion").forEach((b) =>
    b.addEventListener("click", () => { input.value = b.textContent; sendMessage(); }));
  document.querySelectorAll("[data-toggle-err]").forEach((chip) =>
    chip.addEventListener("click", () => {
      const detail = $(`[data-err-detail="${chip.dataset.toggleErr}"]`);
      if (detail) detail.hidden = !detail.hidden;
    }));
  document.querySelectorAll("[data-copy-sql]").forEach((btn) =>
    btn.addEventListener("click", () => {
      navigator.clipboard.writeText(btn.dataset.copySql).then(() => toast("SQL copied"));
    }));
  bindChartControls();

  const scroll = $("#chat-scroll");
  scroll.scrollTop = scroll.scrollHeight;
  if (!busy) input.focus();
}

function emptyStateHtml() {
  return `
    <div class="empty-state">
      <div class="eyebrow">ask the warehouse</div>
      <h1>Questions in, governed SQL out.</h1>
      <p>Runs entirely on this machine: a local model writes Databricks SQL grounded in your team's context pack, executes it with your permissions, and shows every attempt it took.</p>
      <div class="suggestions">
        ${SUGGESTIONS.map((s) => `<button class="suggestion">${esc(s)}</button>`).join("")}
      </div>
    </div>`;
}

let msgSeq = 0;      // per-render id for error-detail toggles
let msgIdSeq = 0;    // stable per-message id for chart view-state

const CHART_WORDS = /\b(bar|line|scatter|area|chart|charts|graph|plot|trend|trending|visuali[sz]e|over time|by (month|week|day|quarter|year))\b/i;

/** Should this answer open as a chart, and if so which type, based on the
 *  question wording? Returns null (stay a table) or a chart type. */
function wantsChart(question) {
  if (!question || !CHART_WORDS.test(question)) return null;
  if (/\bscatter\b/i.test(question)) return "scatter";
  if (/\bbar\b/i.test(question)) return "bar";
  if (/\b(line|trend|trending|over time|by (month|week|day|quarter|year))\b/i.test(question)) return "line";
  return "auto"; // a chart is wanted; use the inferred default type
}

/** Attach chart view-state to a finished SQL message: inferred defaults, and an
 *  auto-open to chart view when the question implied a visual. */
function initChartView(m) {
  if (m.kind !== "sql" || !m.result || !m.result.rows?.length) return;
  const inf = inferChart(m.result.columns, m.result.rows);
  m.chartable = inf.chartable;
  if (!inf.chartable) { m.view = "table"; return; }
  m.chart = { type: inf.type, xIndex: inf.xIndex, yIndexes: inf.yIndexes.slice() };
  const wanted = wantsChart([m.question, m.interpreted].filter(Boolean).join(" "));
  if (wanted) {
    m.view = "chart";
    if (wanted !== "auto") m.chart.type = wanted;
  } else {
    m.view = "table";
  }
}

function msgHtml(m) {
  if (m.role === "user") {
    return `<div class="msg msg-user"><div class="bubble">${esc(m.text)}</div></div>`;
  }
  if (m.error) {
    return `<div class="msg msg-agent"><div class="msg-error">⚠ ${esc(m.error)}</div></div>`;
  }
  if (m.kind === "text") {
    return `<div class="msg msg-agent">${interpretedHtml(m.interpreted)}<div class="plain">${renderMarkdown(m.text)}</div></div>`;
  }
  return `<div class="msg msg-agent">
    ${interpretedHtml(m.interpreted)}
    ${m.summary ? `<p class="summary">${mdInline(m.summary)}</p>` : ""}
    ${thoughtsHtml(m.thinking)}
    ${statementCardHtml(m)}
    ${groundingHtml(m.meta)}
  </div>`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** How a follow-up was read in light of the conversation (lib/rewrite.js), so
 *  a misread is visible before anyone trusts the numbers. */
function interpretedHtml(question) {
  if (!question) return "";
  return `<div class="interpreted" title="Your message, rewritten with the conversation so far. This is what the SQL was written for.">interpreted as <span>${esc(question)}</span></div>`;
}

/** What the answer was grounded on, plus anything the context budget had to
 *  cut — so a wrong answer can be traced to "the column wasn't in the prompt". */
function groundingHtml(meta) {
  if (!meta) return "";
  const b = meta.budget || {};
  const parts = [`grounded on <b>${plural(meta.tablesUsed.length, "table")}</b> · <b>${plural(meta.examplesUsed, "example")}</b> retrieved`];
  if (meta.pinnedTables?.length) {
    parts.push(`<span title="${esc(meta.pinnedTables.join(", "))}">kept ${plural(meta.pinnedTables.length, "table")} from the previous answer</span>`);
  }
  if (b.trimmedTables?.length) {
    const detail = b.trimmedTables.map((t) => `${t.name}: ${t.shown} of ${t.total} columns`).join("\n");
    parts.push(`<span class="grounding-note" title="${esc(detail)}">${plural(b.trimmedTables.length, "table")} trimmed to fit</span>`);
  }
  if (b.droppedTables?.length) {
    parts.push(`<span class="grounding-note" title="${esc(b.droppedTables.join("\n"))}">${plural(b.droppedTables.length, "table")} left out — context full</span>`);
  }
  if (b.historyDropped > 0) {
    const tip = b.rewriteHistoryDropped > 0
      ? "The oldest turns no longer fit and were not sent to the model. For a new topic, start a new conversation."
      : "The oldest turns were not sent with the SQL request, to leave room for tables. They were still used to understand your message.";
    parts.push(`<span class="grounding-note" title="${esc(tip)}">${plural(b.historyDropped, "earlier turn")} not sent</span>`);
  }
  const warn = (meta.contextFull || b.overBudget)
    ? `<div class="grounding-warn">⚠ The prompt filled the model's ${b.numCtx ? `${b.numCtx.toLocaleString()}-token ` : ""}context window, so some context may have been cut. If your machine has the memory, load the model in LM Studio with a larger context length.</div>`
    : "";
  return `<div class="grounding">${parts.join(" · ")}</div>${warn}`;
}

function statementCardHtml(m) {
  const id = ++msgSeq;
  const finalAttempt = m.attempts[m.attempts.length - 1];
  const succeeded = finalAttempt?.status === "succeeded";

  const trail = m.attempts.map((a, i) => {
    const isLast = i === m.attempts.length - 1;
    const chip = a.status === "succeeded"
      ? `<span class="trail-chip ok">✓ ran</span>`
      : a.status === "blocked"
        ? `<span class="trail-chip err">blocked</span>`
        : `<span class="trail-chip err" data-toggle-err="${id}-${i}" title="Show error">✗ attempt ${i + 1}</span>`;
    return chip + (isLast ? "" : `<span class="trail-arrow">→</span>`);
  }).join("");

  const errDetails = m.attempts
    .map((a, i) => a.error
      ? `<div class="stmt-error-detail" data-err-detail="${id}-${i}" hidden>${esc(a.error)}\n\n--- failing sql ---\n${esc(a.sql)}</div>`
      : "")
    .join("");

  return `<div class="stmt">
    <div class="stmt-trail">
      <span class="trail-chip">sql generated</span><span class="trail-arrow">→</span>
      ${trail}
      <span class="trail-meta">${m.attempts.length} attempt${m.attempts.length === 1 ? "" : "s"}</span>
    </div>
    ${errDetails}
    <pre class="stmt-sql">${highlightSql(finalAttempt?.sql || "")}</pre>
    ${succeeded && m.result ? resultBodyHtml(m) : failureNoteHtml(m.attempts)}
    <div class="stmt-actions">
      <button class="btn btn-ghost btn-sm" data-copy-sql="${esc(finalAttempt?.sql || "")}">Copy SQL</button>
    </div>
  </div>`;
}

/** Why there is no result. A fatal failure (timeout, auth, warehouse error)
 *  is shown as-is — rewriting the SQL couldn't have fixed it, so no retry ran. */
function failureNoteHtml(attempts) {
  const last = attempts[attempts.length - 1];
  const text = last?.fatal
    ? `Stopped: ${last.error} This isn't a problem with the SQL, so no fix was attempted.`
    : `Gave up after ${plural(attempts.length, "attempt")}. The last error is shown above — this usually means the context pack needs a better table description or example.`;
  return `<div class="stmt-error-detail" style="border-top:1px solid var(--line-soft)">${esc(text)}</div>`;
}

/** Result area: a Table/Chart toggle (+ chart controls) when the data is
 *  chartable, then the table or the chart per the message's view-state. */
function resultBodyHtml(m) {
  if (!m.chartable) return resultTableHtml(m.result);
  const view = m.view === "chart" ? "chart" : "table";
  const chart = m.chart || {};
  const cols = m.result.columns;

  const seg = `
    <div class="result-toolbar">
      <div class="seg">
        <button class="seg-btn ${view === "table" ? "active" : ""}" data-view="${m.id}:table">Table</button>
        <button class="seg-btn ${view === "chart" ? "active" : ""}" data-view="${m.id}:chart">Chart</button>
      </div>
      ${view === "chart" ? chartControlsHtml(m, chart, cols) : ""}
    </div>`;

  const body = view === "chart" ? renderChart(m.result, chart) : resultTableHtml(m.result);
  return seg + body;
}

function chartControlsHtml(m, chart, cols) {
  const types = [["line", "Line"], ["bar", "Bar"], ["scatter", "Scatter"]];
  const typeBtns = types.map(([t, label]) =>
    `<button class="chip-btn ${chart.type === t ? "active" : ""}" data-chart-type="${m.id}:${t}">${label}</button>`).join("");

  // x selector: any column; y checkboxes: numeric columns only
  const roles = classifyColumns(cols, m.result.rows);
  const xOpts = cols.map((c, i) =>
    `<option value="${i}" ${chart.xIndex === i ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  const yBoxes = cols.map((c, i) => roles[i] === "number"
    ? `<label class="ycheck"><input type="checkbox" data-chart-y="${m.id}:${i}" ${chart.yIndexes.includes(i) ? "checked" : ""}/> ${esc(c.name)}</label>`
    : "").join("");

  return `
    <div class="chart-ctrls">
      <div class="chip-group">${typeBtns}</div>
      ${chart.type !== "scatter" ? `<label class="ctrl-lab">x <select class="mono" data-chart-x="${m.id}">${xOpts}</select></label>` : ""}
      <div class="ychecks">${yBoxes}</div>
    </div>`;
}

function findAgentMsg(id) {
  return state.chat.messages.find((m) => m.id === +id);
}

/** Wire the Table/Chart toggle and chart controls; each mutates the message's
 *  view-state and re-renders (the app's state-driven pattern). */
function bindChartControls() {
  document.querySelectorAll("[data-view]").forEach((b) =>
    b.addEventListener("click", () => {
      const [id, view] = b.dataset.view.split(":");
      const m = findAgentMsg(id); if (!m) return;
      m.view = view; renderChat();
    }));
  document.querySelectorAll("[data-chart-type]").forEach((b) =>
    b.addEventListener("click", () => {
      const [id, t] = b.dataset.chartType.split(":");
      const m = findAgentMsg(id); if (!m) return;
      m.chart.type = t;
      // scatter needs a numeric x; if the current x isn't numeric, pick one
      if (t === "scatter") {
        const roles = classifyColumns(m.result.columns, m.result.rows);
        if (roles[m.chart.xIndex] !== "number") {
          const firstNum = roles.findIndex((r) => r === "number");
          if (firstNum >= 0) m.chart.xIndex = firstNum;
        }
      }
      renderChat();
    }));
  document.querySelectorAll("[data-chart-x]").forEach((sel) =>
    sel.addEventListener("change", () => {
      const m = findAgentMsg(sel.dataset.chartX); if (!m) return;
      m.chart.xIndex = +sel.value;
      m.chart.yIndexes = m.chart.yIndexes.filter((i) => i !== m.chart.xIndex);
      renderChat();
    }));
  document.querySelectorAll("[data-chart-y]").forEach((cb) =>
    cb.addEventListener("change", () => {
      const [id, idx] = cb.dataset.chartY.split(":");
      const m = findAgentMsg(id); if (!m) return;
      const i = +idx;
      const set = new Set(m.chart.yIndexes);
      if (cb.checked) set.add(i); else set.delete(i);
      if (set.size === 0) { cb.checked = true; return; } // keep at least one series
      m.chart.yIndexes = [...set].sort((a, b) => a - b);
      renderChat();
    }));
}

/* Floating chart tooltip — one delegated listener bound once at boot, so it
   survives renderChat()'s full re-renders. Marks carry data-label/x/value. */
function initChartTooltip() {
  let tip = $("#chart-tip");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "chart-tip";
    tip.className = "chart-tip";
    tip.hidden = true;
    document.body.appendChild(tip);
  }
  document.addEventListener("mouseover", (e) => {
    const mark = e.target.closest?.("[data-value]");
    if (!mark) return;
    tip.innerHTML = `<div class="tip-x">${esc(mark.dataset.x || "")}</div>`
      + `<div class="tip-v"><b>${esc(mark.dataset.label || "")}</b> ${esc(mark.dataset.value || "")}</div>`;
    tip.hidden = false;
  });
  document.addEventListener("mousemove", (e) => {
    if (tip.hidden) return;
    tip.style.left = (e.clientX + 14) + "px";
    tip.style.top = (e.clientY + 14) + "px";
  });
  document.addEventListener("mouseout", (e) => {
    if (e.target.closest?.("[data-value]")) tip.hidden = true;
  });
}

function resultTableHtml(r) {
  if (!r.rows.length) return `<div class="result-foot">Query succeeded — 0 rows returned.</div>`;
  return `
    <div class="result-wrap">
      <table class="result">
        <thead><tr>${r.columns.map((c) => `<th>${esc(c.name)}<span class="coltype">${esc(c.type)}</span></th>`).join("")}</tr></thead>
        <tbody>
          ${r.rows.map((row) => `<tr>${row.map((v) => `<td>${v === null ? '<span style="color:var(--faint)">null</span>' : esc(v)}</td>`).join("")}</tr>`).join("")}
        </tbody>
      </table>
    </div>
    <div class="result-foot">${r.rowCount} row${r.rowCount === 1 ? "" : "s"}${r.truncated ? ` · <span title="Raise &quot;Rows per query&quot; in Settings to fetch more">truncated — more rows exist</span>` : ""}</div>`;
}

const PHASE_LABEL = {
  understanding: "reading the conversation…",
  generating: "generating…",
  executing: "running query…",
  summarizing: "summarizing…"
};

// While the model is generating we don't yet know if the answer is a SQL block
// or a plain-text reply (e.g. "what tables do you have?"). Guess from the first
// few characters. Prose while generating a SQL turn is the model's reasoning —
// it goes into a collapsed "thinking" disclosure, never a prominent block. The
// definitive `sql`/`text` events correct any wrong guess.
function classifyDraft(gen) {
  const t = gen.replace(/^\s+/, "");
  if (!t) return "draft";
  if (t.startsWith("```")) return "sql";
  if (/^(select|with|show|describe|desc|explain)\b/i.test(t)) return "sql";
  if (t.length >= 3) return "thinking";
  return "draft";
}

/** Drop fenced ```code``` blocks so the reasoning shown in the disclosure
 *  doesn't repeat the SQL that's already rendered in the statement card. */
function stripFencedSql(text) {
  return String(text || "").replace(/```[\s\S]*?```/g, "").trim();
}

/** Collapsed-by-default "Thinking" disclosure. Native <details> needs no JS
 *  binding and survives renderChat() re-renders. `open` renders it expanded
 *  (unused today — always collapsed). bodyId lets the live stream target it. */
function thoughtsHtml(reasoning, { bodyId = "" } = {}) {
  if (!reasoning) return "";
  return `<details class="thoughts">
    <summary>Thinking</summary>
    <div class="thoughts-body"${bodyId ? ` id="${bodyId}"` : ""}>${renderMarkdown(reasoning)}</div>
  </details>`;
}

function streamingCardHtml(s) {
  const status = `<div class="thinking" id="stream-status"><span class="dot"></span>${esc(s.status)}</div>`;
  const interpreted = interpretedHtml(s.interpreted);

  if (s.mode === "sql") {
    return `<div class="msg msg-agent">
      ${interpreted}
      <p class="summary" id="stream-summary" ${s.summary ? "" : "hidden"}>${mdInline(s.summary)}</p>
      ${thoughtsHtml(s.think)}
      <div class="stmt">
        <div class="stmt-trail" id="stream-trail">${liveTrailHtml(s.attempts)}</div>
        <pre class="stmt-sql" id="stream-gen" ${s.gen ? "" : "hidden"}>${esc(s.gen)}</pre>
        ${status}
      </div>
    </div>`;
  }

  if (s.mode === "text") {
    // a plain-text answer IS the answer — show it normally, never hidden
    return `<div class="msg msg-agent">
      ${interpreted}
      <div class="plain" id="stream-gen" ${s.gen ? "" : "hidden"}>${renderMarkdown(s.gen)}</div>
      ${status}
    </div>`;
  }

  if (s.mode === "thinking") {
    // reasoning before SQL — collapsed by default so it doesn't flash prominently
    return `<div class="msg msg-agent">
      ${interpreted}
      ${status}
      ${thoughtsHtml(s.gen, { bodyId: "stream-think" })}
    </div>`;
  }

  // draft — momentary, before we can tell SQL vs prose; show only the status
  return `<div class="msg msg-agent">${interpreted}${status}</div>`;
}

function liveTrailHtml(attempts) {
  let html = `<span class="trail-chip">sql generated</span>`;
  for (const a of attempts) {
    html += `<span class="trail-arrow">→</span>`;
    html += a.status === "succeeded" ? `<span class="trail-chip ok">✓ ran</span>`
      : a.status === "blocked" ? `<span class="trail-chip err">blocked</span>`
      : `<span class="trail-chip err">✗ failed</span>`;
  }
  return html;
}

/* live DOM updates that avoid re-rendering the whole chat on every token */
function setStreamGen(t) {
  const el = $("#stream-gen");
  if (el) {
    // SQL streams as raw monospace; prose/draft renders Markdown as it arrives.
    if (state.chat.streaming?.mode === "sql") el.textContent = t;
    else el.innerHTML = renderMarkdown(t);
    el.hidden = !t;
  }
  scrollChat();
}
function setStreamThink(t) { const el = $("#stream-think"); if (el) el.innerHTML = renderMarkdown(t); scrollChat(); }
function setStreamSummary(t) { const el = $("#stream-summary"); if (el) { el.innerHTML = mdInline(t); el.hidden = !t; } scrollChat(); }
function setStreamStatus(t) { const el = $("#stream-status"); if (el) el.innerHTML = `<span class="dot"></span>${esc(t)}`; }
function setStreamTrail(a) { const el = $("#stream-trail"); if (el) el.innerHTML = liveTrailHtml(a); }
function scrollChat() { const s = $("#chat-scroll"); if (s) s.scrollTop = s.scrollHeight; }

/** Apply one stream event. Returns true when the turn is finished.
 *  Structural changes (mode switch, finalized SQL, new attempt) re-render the
 *  card; token appends update the relevant node in place to stay smooth. */
function handleStreamEvent(evt, s) {
  switch (evt.type) {
    case "meta":
      if (evt.conversationId) state.chat.conversationId = evt.conversationId;
      return false;
    case "phase":
      s.status = PHASE_LABEL[evt.phase] || "working…";
      if (evt.phase === "generating") { s.gen = ""; s.mode = "draft"; renderChat(); } // reset per generation
      else setStreamStatus(s.status);
      return false;
    case "gen_token":
      s.gen += evt.text;
      if (s.mode === "draft") {
        const m = classifyDraft(s.gen);
        if (m !== "draft") { s.mode = m; renderChat(); return false; } // structure changed
      }
      if (s.mode === "thinking") setStreamThink(s.gen);
      else setStreamGen(s.gen);
      return false;
    case "sql":
      s.think = stripFencedSql(s.gen); // keep the reasoning for the collapsed dropdown
      s.gen = evt.sql;                 // swap the raw token stream for the clean SQL
      s.mode = "sql";
      renderChat();
      return false;
    case "attempt":
      s.attempts.push(evt.attempt);
      s.mode = "sql";
      renderChat();
      return false;
    case "interpreted":
      s.interpreted = evt.question;
      renderChat();
      return false;
    case "result":
      s.status = "rendering results…";
      setStreamStatus(s.status);
      return false;
    case "summary_token":
      s.summary += evt.text;
      setStreamSummary(s.summary);
      return false;
    case "text":
      s.gen = evt.text;              // plain-text answer renders as prose, not a SQL card
      s.mode = "text";
      renderChat();
      return false;
    case "done": {
      const { type, conversationId, ...msg } = evt;
      if (conversationId) state.chat.conversationId = conversationId;
      // Carry the captured reasoning onto the finished SQL answer (text answers
      // have no reasoning to keep — the prose there was the answer itself).
      const thinking = msg.kind === "sql" ? s.think : "";
      const agentMsg = { role: "agent", id: ++msgIdSeq, question: s.question, ...msg, thinking };
      initChartView(agentMsg);
      state.chat.messages.push(agentMsg);
      if (msg.stats) {
        state.diagnostics.last = msg.stats;
        state.diagnostics.history.push(msg.stats);
        if (state.diagnostics.history.length > 50) state.diagnostics.history.shift();
      }
      endStream();
      return true;
    }
    case "error":
      state.chat.messages.push({ role: "agent", error: evt.error });
      endStream();
      return true;
  }
  return false;
}

function endStream() {
  state.chat.busy = false;
  state.chat.streaming = null;
  renderChat();
}

async function sendMessage() {
  const input = $("#composer-input");
  const text = input.value.trim();
  if (!text || state.chat.busy) return;

  state.chat.messages.push({ role: "user", text });
  state.chat.busy = true;
  state.chat.streaming = { status: "generating…", mode: "draft", gen: "", think: "", summary: "", attempts: [], question: text };
  renderChat();

  const s = state.chat.streaming;
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, conversationId: state.chat.conversationId })
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        if (handleStreamEvent(evt, s)) { finished = true; break; }
      }
    }
    // Stream closed without a terminal event (e.g. server crash) — recover.
    if (!finished && state.chat.streaming) {
      state.chat.messages.push({ role: "agent", error: "The response ended unexpectedly." });
      endStream();
    }
  } catch (e) {
    state.chat.messages.push({ role: "agent", error: e.message });
    endStream();
  }
}

/* ───────────────────────────────────────────── pack editor */

async function loadPack() {
  state.pack = await api("/api/pack");
  state.draft = structuredClone(state.pack);
  state.dirty = false;
}

function markDirty() {
  state.dirty = true;
  const note = $("#dirty-note");
  if (note) note.textContent = "unsaved changes";
}

function renderPack() {
  const d = state.draft;
  if (!d) { main.innerHTML = `<div class="pack"><div class="pack-inner">Loading…</div></div>`; return; }

  main.innerHTML = `
    <div class="pack">
      <div class="pack-inner">
        <div class="pack-head">
          <div>
            <div class="eyebrow">context pack · the genie space</div>
            <h1>${esc(d.name)}</h1>
            <div class="meta">${d.updated_at ? `updated ${new Date(d.updated_at).toLocaleString()}` : "not yet saved"}</div>
          </div>
          <div class="spacer"></div>
          <span class="version-badge">v${d.version}</span>
          <button class="btn btn-sm" id="btn-export">Export</button>
          <button class="btn btn-sm" id="btn-import">Import</button>
        </div>

        <div class="tabs">
          ${["tables", "examples", "instructions", "relationships", "preview"].map((t) =>
            `<button class="tab ${state.packTab === t ? "active" : ""}" data-tab="${t}">${t}</button>`).join("")}
        </div>

        <div id="tab-body">${packTabHtml(d)}</div>

        <div class="save-bar">
          <button class="btn btn-primary" id="btn-save-pack">Save pack (v${d.version} → v${d.version + 1})</button>
          <span class="dirty-note" id="dirty-note">${state.dirty ? "unsaved changes" : ""}</span>
        </div>
      </div>
    </div>`;

  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => { state.packTab = t.dataset.tab; renderPack(); }));
  $("#btn-save-pack").addEventListener("click", savePack);
  $("#btn-export").addEventListener("click", () => { window.location.href = "/api/pack/export"; });
  $("#btn-import").addEventListener("click", importPack);
  bindPackTab();
}

function packTabHtml(d) {
  switch (state.packTab) {
    case "instructions":
      return `
        <p class="hint">Business rules the model should always follow — fiscal calendars, metric definitions, naming taxonomies, default filters. This is injected into every prompt.</p>
        <textarea id="f-instructions" rows="10">${esc(d.instructions)}</textarea>
        <label>Pack name</label>
        <input type="text" id="f-name" value="${esc(d.name)}" />`;

    case "tables":
      return `
        <div class="card">
          <div class="eyebrow" style="margin-bottom:10px">sync from databricks</div>
          <div class="grid-2">
            <div><label>Catalog</label><input type="text" id="sync-catalog" placeholder="main" class="mono" /></div>
            <div><label>Schema</label><input type="text" id="sync-schema" placeholder="gold" class="mono" /></div>
          </div>
          <label>Tables (optional, comma-separated — blank = all)</label>
          <input type="text" id="sync-tables" placeholder="campaign_performance_daily, campaigns" class="mono" />
          <div class="actions-row">
            <button class="btn" id="btn-sync">Pull table metadata</button>
            <button class="btn btn-ghost" id="btn-reindex" title="Embed table descriptions and examples for semantic retrieval">Rebuild search index</button>
          </div>
          <p class="hint" style="margin-bottom:0">Pulls columns, types, and comments from information_schema. Your descriptions and synonyms are preserved on re-sync.</p>
          <p class="hint" id="reindex-out" style="margin-bottom:0"></p>
        </div>
        ${d.tables.length === 0 ? `<p class="hint">No tables yet. Sync a schema above — this is what the model is allowed to query.</p>` : ""}
        ${d.tables.map((t, i) => `
          <div class="card">
            <div class="card-row">
              <div>
                <div class="card-title">${esc(t.full_name)}</div>
                <div class="card-sub">${t.columns.length} columns</div>
              </div>
              <div class="spacer"></div>
              <button class="btn btn-ghost btn-sm" data-toggle-cols="${i}">Columns</button>
              <button class="btn btn-ghost btn-sm btn-danger" data-del-table="${i}">Remove</button>
            </div>
            <label>Description — what is this table, at what grain?</label>
            <textarea data-table-desc="${i}" rows="2">${esc(t.description)}</textarea>
            <label>Synonyms — what do stakeholders call this?</label>
            <input type="text" data-table-syn="${i}" value="${esc((t.synonyms || []).join(", "))}" placeholder="media performance, ad spend" />
            <div class="cols" data-cols="${i}" hidden>
              ${t.columns.map((c) => `<div class="col-line"><span class="col-name">${esc(c.name)}</span><span class="col-type">${esc(c.type)}</span><span class="col-comment">${esc(c.comment || "—")}</span></div>`).join("")}
            </div>
          </div>`).join("")}`;

    case "examples":
      return `
        <p class="hint">Trusted question → SQL pairs. The agent retrieves the most similar ones per question and uses them as few-shot examples — the single biggest quality lever you have.</p>
        <button class="btn" id="btn-add-example">Add example</button>
        ${d.examples.map((ex, i) => `
          <div class="card" style="margin-top:12px">
            <div class="card-row">
              <div class="card-sub" style="margin:0; color:var(--text)">${esc(ex.question)}</div>
              <div class="spacer"></div>
              <button class="btn btn-ghost btn-sm" data-edit-example="${i}">Edit</button>
              <button class="btn btn-ghost btn-sm btn-danger" data-del-example="${i}">Remove</button>
            </div>
            <pre class="stmt-sql" style="padding:10px 0 0">${highlightSql(ex.sql)}</pre>
            ${ex.notes ? `<div class="hint" style="margin:8px 0 0">${esc(ex.notes)}</div>` : ""}
          </div>`).join("")}`;

    case "relationships":
      return `
        <p class="hint">Join hints in plain language, e.g. "fact.campaign_id joins to dim_campaigns.campaign_id (many-to-one)".</p>
        <button class="btn" id="btn-add-rel">Add relationship</button>
        ${d.relationships.map((r, i) => `
          <div class="card" style="margin-top:12px">
            <div class="card-row">
              <input type="text" data-rel="${i}" value="${esc(r.description)}" class="mono" />
              <button class="btn btn-ghost btn-sm btn-danger" data-del-rel="${i}">✕</button>
            </div>
          </div>`).join("")}`;

    case "preview":
      return `
        <p class="hint">Type a question to see the exact system prompt the agent will build — which tables and examples get retrieved. Save the pack first to preview unsaved edits.</p>
        <div class="card-row">
          <input type="text" id="preview-q" placeholder="What was spend by platform last month?" />
          <button class="btn" id="btn-preview">Build prompt</button>
        </div>
        <div id="preview-scores" style="margin-top:14px"></div>
        <pre class="stmt-sql" id="preview-out" style="margin-top:14px; white-space:pre-wrap; border:1px solid var(--line-soft); border-radius:10px; background:var(--surface)"></pre>`;
  }
}

function bindPackTab() {
  const d = state.draft;

  $("#f-instructions")?.addEventListener("input", (e) => { d.instructions = e.target.value; markDirty(); });
  $("#f-name")?.addEventListener("input", (e) => { d.name = e.target.value; markDirty(); });

  $("#btn-sync")?.addEventListener("click", async () => {
    const catalog = $("#sync-catalog").value.trim();
    const schema = $("#sync-schema").value.trim();
    const tables = $("#sync-tables").value.split(",").map((s) => s.trim()).filter(Boolean);
    if (!catalog || !schema) return toast("Catalog and schema are required", true);
    const btn = $("#btn-sync");
    btn.disabled = true; btn.textContent = "Syncing…";
    try {
      const res = await api("/api/pack/sync-tables", { method: "POST", body: { catalog, schema, tables: tables.length ? tables : undefined } });
      state.pack = res.pack;
      state.draft = structuredClone(res.pack);
      state.dirty = false;
      toast(`Synced ${res.syncedCount} tables (pack is now v${res.pack.version})`);
      renderPack();
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false; btn.textContent = "Pull table metadata";
    }
  });

  // Warms the embedding cache. Cheap to click twice — only entries whose text
  // changed are re-embedded, so a second run reports everything cached.
  $("#btn-reindex")?.addEventListener("click", async () => {
    const btn = $("#btn-reindex");
    const out = $("#reindex-out");
    btn.disabled = true; btn.textContent = "Indexing…";
    out.textContent = "Embedding table descriptions and examples — this can take a moment on CPU.";
    try {
      const r = await api("/api/pack/reindex", { method: "POST", body: {} });
      out.textContent = `${r.embedded} embedded · ${r.cached} already cached${r.pruned ? ` · ${r.pruned} pruned` : ""} · ${r.model} (${r.dim}d) in ${(r.ms / 1000).toFixed(1)}s`;
    } catch (e) {
      out.textContent = "";
      toast(e.message, true);
    } finally {
      btn.disabled = false; btn.textContent = "Rebuild search index";
    }
  });

  document.querySelectorAll("[data-toggle-cols]").forEach((b) =>
    b.addEventListener("click", () => {
      const cols = $(`[data-cols="${b.dataset.toggleCols}"]`);
      cols.hidden = !cols.hidden;
    }));
  document.querySelectorAll("[data-del-table]").forEach((b) =>
    b.addEventListener("click", () => { d.tables.splice(+b.dataset.delTable, 1); markDirty(); renderPack(); }));
  document.querySelectorAll("[data-table-desc]").forEach((el) =>
    el.addEventListener("input", () => { d.tables[+el.dataset.tableDesc].description = el.value; markDirty(); }));
  document.querySelectorAll("[data-table-syn]").forEach((el) =>
    el.addEventListener("input", () => {
      d.tables[+el.dataset.tableSyn].synonyms = el.value.split(",").map((s) => s.trim()).filter(Boolean);
      markDirty();
    }));

  $("#btn-add-example")?.addEventListener("click", () => exampleModal(null));
  document.querySelectorAll("[data-edit-example]").forEach((b) =>
    b.addEventListener("click", () => exampleModal(+b.dataset.editExample)));
  document.querySelectorAll("[data-del-example]").forEach((b) =>
    b.addEventListener("click", () => { d.examples.splice(+b.dataset.delExample, 1); markDirty(); renderPack(); }));

  $("#btn-add-rel")?.addEventListener("click", () => { d.relationships.push({ description: "" }); markDirty(); renderPack(); });
  document.querySelectorAll("[data-rel]").forEach((el) =>
    el.addEventListener("input", () => { d.relationships[+el.dataset.rel].description = el.value; markDirty(); }));
  document.querySelectorAll("[data-del-rel]").forEach((b) =>
    b.addEventListener("click", () => { d.relationships.splice(+b.dataset.delRel, 1); markDirty(); renderPack(); }));

  $("#btn-preview")?.addEventListener("click", async () => {
    const q = $("#preview-q").value.trim();
    if (!q) return;
    const btn = $("#btn-preview");
    btn.disabled = true; btn.textContent = "Building…";
    try {
      const res = await api("/api/prompt-preview", { method: "POST", body: { question: q } });
      $("#preview-out").textContent = res.prompt;
      $("#preview-scores").innerHTML = retrievalScoresHtml(res);
    } catch (e) {
      toast(e.message, true);
    } finally {
      btn.disabled = false; btn.textContent = "Build prompt";
    }
  });
}

/* How each candidate ranked, so the data team can tell whether a pack's
   descriptions are actually pulling their weight. Switch retrievalMode in
   Settings and re-run the same question to A/B lexical against hybrid. */
function retrievalScoresHtml(res) {
  const modeNote = {
    "hybrid": "keyword + embedding, fused by reciprocal rank",
    "lexical": "keyword only",
    "embedding": "embedding only",
    "lexical-fallback": "embeddings unavailable — check that the embedding model is pulled"
  }[res.mode] || "";

  const rows = (list) => list.map((r) => `
    <tr style="opacity:${r.used ? 1 : 0.45}">
      <td style="padding:3px 10px 3px 0" title="${r.pinned ? "pinned from the previous answer" : ""}">${r.pinned ? "📌" : r.used ? "✓" : ""}</td>
      <td style="padding:3px 10px 3px 0" class="mono">${esc(r.label)}</td>
      <td style="padding:3px 10px 3px 0; text-align:right">${r.lex.toFixed(2)}</td>
      <td style="padding:3px 10px 3px 0; text-align:right">${r.vec === null ? "—" : r.vec.toFixed(3)}</td>
      <td style="padding:3px 0; text-align:right">${r.rrf.toFixed(5)}</td>
    </tr>`).join("");

  const section = (title, list) => !list?.length ? "" : `
    <div class="eyebrow" style="margin:10px 0 4px">${title}</div>
    <table style="width:100%; font-size:12px; border-collapse:collapse">
      <tr class="hint"><th></th><th style="text-align:left">candidate</th><th style="text-align:right">lex</th><th style="text-align:right">cos</th><th style="text-align:right">rrf</th></tr>
      ${rows(list)}
    </table>`;

  const b = res.budget;
  const budgetNote = b ? `<div class="card-sub">prompt ≈ ${b.promptTokens.toLocaleString()} tokens of the ${b.numCtx.toLocaleString()}-token window
        (reserved: ${b.reserved.answer} answer · ${b.reserved.repairs} repairs · ${b.reserved.conversation} conversation)
        ${b.trimmedTables.length ? ` · trimmed: ${esc(b.trimmedTables.map((t) => `${t.name} (${t.shown}/${t.total} cols)`).join(", "))}` : ""}
        ${b.droppedTables.length ? ` · left out: ${esc(b.droppedTables.join(", "))}` : ""}
        ${b.droppedExamples ? ` · ${b.droppedExamples} example(s) didn't fit` : ""}
        ${b.overBudget ? ` · <span style="color:var(--err)">over budget</span>` : ""}</div>` : "";

  return `
    <div class="card" style="padding:12px 14px">
      <div class="card-sub">retrieval: <span class="mono">${esc(res.mode)}</span>${modeNote ? ` — ${esc(modeNote)}` : ""}
        · example floor cos ≥ ${res.scores?.minSimilarity ?? "—"}</div>
      ${budgetNote}
      ${section("tables", res.scores?.tables)}
      ${section("examples", res.scores?.examples)}
    </div>`;
}

async function savePack() {
  try {
    state.pack = await api("/api/pack", { method: "PUT", body: state.draft });
    state.draft = structuredClone(state.pack);
    state.dirty = false;
    toast(`Saved — pack is now v${state.pack.version}`);
    renderPack();
  } catch (e) {
    toast(e.message, true);
  }
}

function importPack() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/json";
  input.onchange = async () => {
    try {
      const text = await input.files[0].text();
      const pack = JSON.parse(text);
      state.pack = await api("/api/pack", { method: "PUT", body: pack });
      state.draft = structuredClone(state.pack);
      state.dirty = false;
      toast(`Imported "${state.pack.name}" (now v${state.pack.version})`);
      renderPack();
    } catch (e) {
      toast(`Import failed: ${e.message}`, true);
    }
  };
  input.click();
}

/* ───────────────────────────────────────────── example modal */

function openModal(html) {
  $("#modal").innerHTML = html;
  $("#modal-backdrop").hidden = false;
}
function closeModal() { $("#modal-backdrop").hidden = true; }
$("#modal-backdrop").addEventListener("click", (e) => {
  if (e.target === $("#modal-backdrop")) closeModal();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

function exampleModal(index) {
  const ex = index !== null ? state.draft.examples[index] : { question: "", sql: "", notes: "" };
  openModal(`
    <h2>${index !== null ? "Edit" : "Add"} example query</h2>
    <div class="modal-sub">A trusted question → SQL pair the model can imitate.</div>
    <label>Question, as a stakeholder would ask it</label>
    <input type="text" id="ex-q" value="${esc(ex.question)}" />
    <label>SQL (validated — run it in Databricks first)</label>
    <textarea id="ex-sql" class="mono" rows="9">${esc(ex.sql)}</textarea>
    <label>Notes for the model (optional)</label>
    <input type="text" id="ex-notes" value="${esc(ex.notes || "")}" />
    <div class="modal-actions">
      <button class="btn btn-ghost" id="ex-cancel">Cancel</button>
      <button class="btn btn-primary" id="ex-save">${index !== null ? "Update" : "Add"} example</button>
    </div>`);
  $("#ex-cancel").addEventListener("click", closeModal);
  $("#ex-save").addEventListener("click", () => {
    const next = {
      question: $("#ex-q").value.trim(),
      sql: $("#ex-sql").value.trim(),
      notes: $("#ex-notes").value.trim()
    };
    if (!next.question || !next.sql) return toast("Question and SQL are both required", true);
    if (index !== null) state.draft.examples[index] = next;
    else state.draft.examples.push(next);
    markDirty();
    closeModal();
    renderPack();
  });
}

/* ───────────────────────────────────────────── settings modal */

/** Inference metrics for admins — last query + session average. Reads
 *  session-scoped client state; the server terminal log is the durable record. */
function diagnosticsHtml() {
  const { last, history } = state.diagnostics;
  if (!last) {
    return `<div class="hint" style="margin:0">No queries yet this session — ask something, then reopen Settings.</div>`;
  }
  // Session average tok/s = total generated tokens / total generation seconds.
  const totGen = history.reduce((a, s) => a + (s.genTokens || 0), 0);
  const totSec = history.reduce((a, s) => a + (s.genSeconds || 0), 0);
  const avg = totSec ? (totGen / totSec).toFixed(1) : "n/a";
  const rate = last.genTokPerSec != null ? `${last.genTokPerSec}` : "n/a";
  return `
    <div class="diag">
      <div class="diag-row"><span>Last query</span><b>${rate} tok/s</b></div>
      <div class="diag-sub">${last.genTokens} generated · ${last.promptTokens} prompt tokens · ${last.llmCalls} model call${last.llmCalls === 1 ? "" : "s"}</div>
      <div class="diag-sub">${last.wallSeconds}s total · ${last.totalModelSeconds}s model${last.firstTokenSeconds ? ` · ${last.firstTokenSeconds}s to first token` : ""} · ${esc(last.model)}</div>
      ${last.numCtx ? `<div class="diag-sub">${last.numCtx.toLocaleString()}-token context ${last.contextSource === "lmstudio" ? "(as loaded in LM Studio)" : "(from Settings — LM Studio didn't report it)"}</div>` : ""}
      <div class="diag-row" style="margin-top:8px"><span>Session (${history.length} quer${history.length === 1 ? "y" : "ies"})</span><b>${avg} tok/s avg</b></div>
    </div>`;
}

/** Fill a model <select> with the models downloaded in LM Studio: chat models
 *  for "s-model" (plus "Auto", the model LM Studio has loaded), embedding
 *  models for "s-embed-model". `preselect` (the saved model) wins on first
 *  open; afterwards we keep whatever is currently chosen. The saved/chosen
 *  model is always kept as an option even if LM Studio doesn't list it (or
 *  isn't running), so Save never loses it. */
async function refreshModels(preselect, selId = "s-model") {
  const sel = $(`#${selId}`);
  const status = $(`#${selId}-status`);
  if (!sel) return;
  const chat = selId === "s-model";
  const want = (preselect ?? sel.value ?? "").trim();
  const url = $("#s-lmstudio")?.value.trim();

  status.textContent = "Loading models…";
  let data;
  try {
    data = await api("/api/models" + (url ? `?url=${encodeURIComponent(url)}` : ""));
  } catch {
    data = { ok: false, models: [] };
  }

  const all = data.models || [];
  const models = all.filter((m) => (chat ? m.type !== "embeddings" : m.type === "embeddings"));
  // Same matching as the server: exact, else with or without the publisher prefix.
  const lower = want.toLowerCase();
  const found = !want ? null
    : models.find((m) => m.id === want) || models.find((m) => m.id.toLowerCase() === lower) ||
      models.find((m) => m.id.toLowerCase().endsWith("/" + lower) || lower.endsWith("/" + m.id.toLowerCase()));
  const describe = (m) => [
    m.id,
    m.loaded ? "loaded" : "",
    m.loaded && m.contextLength ? `${m.contextLength.toLocaleString()} ctx` : ""
  ].filter(Boolean).join(" · ");

  const options = models.map((m) => ({ value: m.id, label: describe(m) }));
  if (want && !found) options.unshift({ value: want, label: `${want} (not in LM Studio)` });
  if (chat) {
    const loaded = models.find((m) => m.loaded);
    options.unshift({ value: "", label: `Auto — the model loaded in LM Studio${loaded ? ` (now ${loaded.id})` : ""}` });
  }
  const selectedVal = found ? found.id : want || (options[0]?.value ?? "");
  sel.innerHTML = options.map((o) =>
    `<option value="${esc(o.value)}" ${o.value === selectedVal ? "selected" : ""}>${esc(o.label)}</option>`).join("");

  const kind = chat ? "chat model" : "embedding model";
  if (!data.ok) status.textContent = "LM Studio not reachable — start its server (Developer tab, or: lms server start) and click ↻";
  else if (want && !found) status.textContent = `Not in LM Studio — download it there (or: lms get ${want})`;
  else if (chat && found && found.loaded === false) status.textContent = `Not loaded — load it in LM Studio with a context length of 8192 or more (or: lms load ${found.id} --context-length 16384)`;
  else if (chat && found?.loaded && found.contextLength && found.contextLength < 8192) status.textContent = `Loaded with only ${found.contextLength.toLocaleString()} tokens of context — reload it with 8192 or more for room to fit the schema`;
  else status.textContent = `${models.length} ${kind}${models.length === 1 ? "" : "s"} in LM Studio`;
}

async function settingsModal() {
  const s = await api("/api/settings");
  openModal(`
    <h2>Settings</h2>
    <div class="modal-sub">Stored locally in config.json — nothing leaves this machine except calls to your own Databricks workspace.</div>
    <label>Databricks workspace URL</label>
    <input type="text" id="s-host" value="${esc(s.databricksHost)}" placeholder="https://dbc-xxxx.cloud.databricks.com" class="mono" />
    <label>Personal access token ${s.hasToken ? "(saved — leave to keep)" : ""}</label>
    <input type="password" id="s-token" value="${esc(s.databricksToken)}" placeholder="dapi…" class="mono" />
    <label>SQL warehouse ID</label>
    <input type="text" id="s-wh" value="${esc(s.warehouseId)}" placeholder="abc123def456" class="mono" />
    <label>LM Studio server URL</label>
    <input type="text" id="s-lmstudio" value="${esc(s.lmStudioUrl)}" placeholder="http://127.0.0.1:1234" class="mono" />
    <label>Model</label>
    <div style="display:flex; gap:8px; align-items:center">
      <select id="s-model" class="mono"></select>
      <button class="btn btn-sm" id="s-model-refresh" type="button" title="Reload models from LM Studio">↻</button>
    </div>
    <div class="hint" id="s-model-status" style="margin-top:6px">Loading models…</div>

    <div class="diag-head">Retrieval <span class="diag-tag">how tables are picked</span></div>
    <label>Mode</label>
    <select id="s-retrieval" class="mono">
      ${[["hybrid", "Hybrid — keyword + embeddings (recommended)"],
         ["lexical", "Lexical — keyword only, no embedding calls"],
         ["embedding", "Embedding — semantic only"]]
        .map(([v, label]) => `<option value="${v}" ${s.retrievalMode === v ? "selected" : ""}>${esc(label)}</option>`).join("")}
    </select>
    <label>Embedding model</label>
    <div style="display:flex; gap:8px; align-items:center">
      <select id="s-embed-model" class="mono"></select>
      <button class="btn btn-sm" id="s-embed-refresh" type="button" title="Reload models from LM Studio">↻</button>
    </div>
    <div class="hint" id="s-embed-model-status" style="margin-top:6px">Loading models…</div>
    <div class="grid-2">
      <div><label>Max tables in prompt</label><input type="number" id="s-max-tables" min="1" value="${esc(String(s.maxTables))}" class="mono" /></div>
      <div><label>Max examples in prompt</label><input type="number" id="s-max-examples" min="0" value="${esc(String(s.maxExamples))}" class="mono" /></div>
    </div>
    <p class="hint">Rebuild the search index from Context pack → Tables after editing descriptions. If embeddings are unavailable, retrieval silently falls back to keyword ranking — the preview tab shows which mode actually ran.</p>

    <div class="diag-head">Limits <span class="diag-tag">context, rows, timeouts</span></div>
    <div class="grid-2">
      <div><label>Context length if not reported</label><input type="number" id="s-num-ctx" min="2048" step="1024" value="${esc(String(s.numCtx))}" class="mono" /></div>
      <div><label>Rows per query</label><input type="number" id="s-row-limit" min="1" value="${esc(String(s.rowLimit))}" class="mono" /></div>
      <div><label>LLM timeout (s of silence)</label><input type="number" id="s-llm-timeout" min="10" value="${esc(String(s.llmTimeoutSec))}" class="mono" /></div>
      <div><label>Query timeout (s)</label><input type="number" id="s-query-timeout" min="10" value="${esc(String(s.queryTimeoutSec))}" class="mono" /></div>
      <div><label>Repair attempts</label><input type="number" id="s-max-retries" min="0" value="${esc(String(s.maxRetries))}" class="mono" /></div>
    </div>
    <p class="hint">The prompt is sized to the context length the model is loaded with in LM Studio; the setting above is only used when LM Studio doesn't report it. To fit more schema, load the model with a larger context length — it needs more memory (roughly 1–2 GB per extra 8k tokens on a 14B model). Timed-out queries are cancelled on the warehouse.</p>

    <div class="diag-head">Diagnostics <span class="diag-tag">inference speed</span></div>
    ${diagnosticsHtml()}

    <div class="modal-actions">
      <button class="btn btn-ghost" id="s-cancel">Cancel</button>
      <button class="btn btn-primary" id="s-save">Save & test</button>
    </div>`);

  // Populate the model dropdowns from LM Studio; refresh on demand or when the
  // URL changes.
  refreshModels(s.chatModel);
  refreshModels(s.embeddingModel, "s-embed-model");
  $("#s-model-refresh").addEventListener("click", () => refreshModels());
  $("#s-embed-refresh").addEventListener("click", () => refreshModels(undefined, "s-embed-model"));
  $("#s-lmstudio").addEventListener("change", () => {
    refreshModels();
    refreshModels(undefined, "s-embed-model");
  });

  $("#s-cancel").addEventListener("click", closeModal);
  $("#s-save").addEventListener("click", async () => {
    try {
      await api("/api/settings", {
        method: "PUT",
        body: {
          databricksHost: $("#s-host").value.trim(),
          databricksToken: $("#s-token").value.trim(),
          warehouseId: $("#s-wh").value.trim(),
          lmStudioUrl: $("#s-lmstudio").value.trim(),
          chatModel: $("#s-model").value.trim(),
          embeddingModel: $("#s-embed-model").value.trim(),
          retrievalMode: $("#s-retrieval").value,
          maxTables: $("#s-max-tables").value,
          maxExamples: $("#s-max-examples").value,
          numCtx: $("#s-num-ctx").value,
          rowLimit: $("#s-row-limit").value,
          llmTimeoutSec: $("#s-llm-timeout").value,
          queryTimeoutSec: $("#s-query-timeout").value,
          maxRetries: $("#s-max-retries").value
        }
      });
    } catch (e) {
      return toast(e.message, true); // e.g. a limit below its minimum — keep the modal open
    }
    closeModal();
    toast("Settings saved — testing connections…");
    await pollHealth();
    const h = state.health;
    if (h?.databricks?.ok && h?.llm?.ok) toast("Connected to Databricks and LM Studio ✓");
    else toast(`${!h?.databricks?.ok ? "Databricks: " + (h?.databricks?.detail || "failed") : ""} ${!h?.llm?.ok ? "· LM Studio: " + (h?.llm?.detail || "failed") : ""}`.trim(), true);
  });
}

$("#btn-settings").addEventListener("click", settingsModal);

/* ───────────────────────────────────────────── router */

async function route() {
  const hash = location.hash.replace("#/", "") || "chat";
  state.route = ["chat", "pack"].includes(hash) ? hash : "chat";
  document.querySelectorAll(".nav-item").forEach((a) =>
    a.classList.toggle("active", a.dataset.route === state.route));
  if (state.route === "pack") {
    if (!state.draft) await loadPack().catch((e) => toast(e.message, true));
    renderPack();
  } else {
    renderChat();
  }
}

window.addEventListener("hashchange", route);

/* ───────────────────────────────────────────── boot */

route();
pollHealth();
setInterval(pollHealth, 30_000);
initChartTooltip();
