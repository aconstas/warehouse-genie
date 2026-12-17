# Warehouse Genie (local)
<img width="1276" height="810" alt="image" src="https://github.com/user-attachments/assets/11e90dc9-ee11-47bc-b913-67b687734c34" />

A self-hosted, Genie-style NL→SQL agent for Databricks. A local model (via Ollama) writes Spark SQL grounded in a curated **context pack** — your team's equivalent of a Genie space — executes it through the Databricks SQL Statement Execution API with the user's own permissions, self-heals on errors, and shows every attempt it took.

Nothing leaves the machine except calls to your own Databricks workspace.

## Prerequisites

- Node.js 18+
- [Ollama](https://ollama.com) running locally with a model pulled, e.g. `ollama pull qwen3:14b`
- A Databricks workspace URL, a personal access token, and a SQL warehouse ID
  (warehouse ID is the last segment of the warehouse's URL, or Compute → SQL warehouses → your warehouse → Connection details)

## Run it

```bash
npm install
npm start          # → http://127.0.0.1:4177
```

First launch:

1. **Settings** (bottom of sidebar) → add workspace URL, PAT, warehouse ID, Ollama model. Both health pills should go green.
2. **Context pack → tables** → sync a catalog.schema. This pulls tables, columns, types, and comments from `information_schema`.
3. Write **descriptions and synonyms** for each table, add **instructions** (metric definitions, fiscal calendar, default filters), and add a few **example** question→SQL pairs.
4. **Ask** something.

No context pack ships with the repo (`context-pack.json` is gitignored because it describes internal schemas). Build one by syncing a schema as above, or **Import** a pack JSON someone shared with you — imports are validated, and a malformed pack is rejected with the path to the problem (e.g. `tables[3] (main.gold.sales).columns must be a list`).

Run the tests with `npm test` (no Ollama or Databricks needed — both are stubbed).

## Architecture

```
public/           vanilla JS SPA (chat + context pack editor)
server.js         Express, binds 127.0.0.1 only
lib/agent.js      the loop: build prompt → generate → guard → execute → repair on error → summarize
lib/prompt.js     system prompt assembly, sized to the model's context window
lib/sqlGuard.js   read-only statement check (escape-aware SQL lexer)
lib/retrieval.js  hybrid ranking of tables + examples per question (keyword + embeddings)
lib/embeddings.js embedding cache + cosine search over the pack (per-space JSON sidecar)
lib/databricks.js SQL Statement Execution API + information_schema metadata sync
lib/ollama.js     local chat completions (strips qwen3 <think> blocks) + embeddings
lib/contextPack.js versioned JSON store — the "Genie space" — with schema validation
lib/config.js     config.json settings, env-var overrides
lib/http.js       timeouts and cancellation shared by the Ollama and Databricks clients
```

The agent turn, end to end:

0. In a conversation, first rewrite the latest message as a question that stands on its own (see below).
1. Retrieve the most relevant tables and example pairs from the context pack. Keyword overlap and embedding similarity are ranked separately and fused (reciprocal rank), so exact identifiers and business-language paraphrases both hit. If Ollama or the embedding model is unavailable, retrieval degrades to keyword-only rather than failing the turn.
2. Build a system prompt — instructions → table schemas → join hints → retrieved examples → rules — **sized to the model's context window** (see below).
3. Ask Ollama. If the model replies in prose (ambiguous question), that's surfaced as a clarification instead of SQL.
4. Guardrail: only a single read statement (`SELECT`/`WITH`/`SHOW`/`DESCRIBE`/`EXPLAIN`) is executed. The check lexes the SQL the way Spark does (backslash escapes, `r'…'` raw strings, nested comments) and blocks if any plausible reading exposes a write, a second statement, or a side-effecting function such as `http_request()`.
5. Execute via `POST /api/2.0/sql/statements`, asynchronously with polling, so the statement can always be cancelled: after **Query timeout**, or as soon as the browser disconnects. All result chunks are read up to **Rows per query**, and truncation is reported.
6. On a SQL error, the Databricks error is fed back to the model for a fix — up to **Repair attempts** times. Failures rewriting can't fix (timeouts, auth or HTTP errors) stop immediately instead. Every attempt is visible in the UI's statement trail.
7. A second small LLM call summarizes the result in a sentence or two. It sees totals computed over all returned rows, and is told when the result was cut off so it doesn't state totals for data it never saw.

### Conversations

Like any chat built on an LLM, the model keeps nothing between calls: every turn resends the conversation. What matters is what gets resent.

- **Each message is rewritten to stand on its own first.** One short model call, with the conversation but no schema, turns "the one you already showed", "and for loyalists?" or a bare "T1" (answering a clarifying question) into a complete question such as "Monthly GMA T1 luxury win rate for 2026". Retrieval, SQL generation and the result summary all use that version, and the answer shows it as *interpreted as …*, so a misread is visible before anyone trusts the numbers. If the rewrite fails or returns something unusable, the turn goes on with the message as typed.
- **Past answers are replayed with what the user saw.** Each earlier turn goes back to the model as its question, its SQL, and the one-line summary shown to the user, so a reference to an earlier result points at something the model has.
- **The tables the previous answer queried are always kept in the prompt**, so "now break that out by month" still sees the table it is extending.
- **Clarifications are remembered.** When the model asks a question instead of writing SQL, that exchange is kept, so the user's reply reaches the model together with the question it answers. An open clarification is never cut from the history.
- **The oldest turns are left out first when a conversation outgrows its budget**, like Genie does. The system prompt (instructions, schema, rules) is built separately and is never part of what gets cut. The rewrite call has no schema, so it can take a much longer history than the SQL call; the answer's footer says when earlier turns weren't sent. For a new topic, start a new conversation. The server keeps the last 20 turns of each conversation, in memory only.

### Fitting the context window

A prompt that doesn't fit Ollama's context window (`num_ctx`) is either trimmed silently (older Ollama: schema or history vanish without an error) or rejected (newer Ollama: "the prompt is longer than the context length"). So the prompt is built against a budget: **Context window** minus room for the answer, for repair rounds, and for the conversation. Tables fill it in rank order; when they don't all fit, wide tables are trimmed to the columns most relevant to the question (plus join keys and dates), and only then are the lowest-ranked tables left out — never the ones a follow-up builds on. Join hints are only included when every table they mention is in the prompt.

The token count is an estimate, and Ollama's usable window can be smaller than the number requested, so if Ollama still rejects the prompt it is rebuilt for a smaller window and retried (twice at most). If it never fits, the error says what to change. The answer's footer says when tables were trimmed or left out (hover for detail), and warns when the window was full. The **preview** tab shows the token estimate and what was cut for any question.

## The data team workflow (context pack = Genie space)

| Genie space concept | Here |
| --- | --- |
| Included tables | **tables** tab (synced from Unity Catalog, descriptions/synonyms curated by hand) |
| General instructions | **instructions** tab |
| Example SQL / trusted assets | **examples** tab |
| Join hints | **relationships** tab |
| Sharing the space | **Export** → distribute the JSON → users **Import** (or ship it from S3/CloudFront later) |

The **preview** tab shows the exact prompt built for any question — use it to debug why the model picked the wrong table or missed an example.

Packs are versioned: every save bumps `version`, which is what you'd key a remote "pack update available" check on in the packaged app.

## Settings

Besides the connections, Settings → **Limits** controls:

| Setting | Default | What it does |
| --- | --- | --- |
| Context window | 8192 | Ollama `num_ctx`. The prompt is sized to it. Larger fits more schema but needs more memory (roughly 1–2 GB per extra 8k tokens on a 14B model). |
| Rows per query | 1000 | Rows fetched per statement; the prompt asks the model for the same `LIMIT`. |
| LLM timeout | 300 s | Give up if Ollama sends nothing for this long (a model too large for the machine, a wedged runner). |
| Query timeout | 180 s | Cancel the statement on the warehouse after this long, including a cold start. |
| Repair attempts | 2 | How many times a SQL error is sent back to the model for a fix. |

## Security notes (prototype-grade)

- The server binds `127.0.0.1` only. The PAT is stored in plain text in `config.json` — fine for a personal prototype; the packaged app should use OS keychain storage and Databricks U2M OAuth instead.
- The read-only statement guard is a convenience, not a substitute for governance. It is deliberately strict (it would rather block `'don\'t delete'` than miss a write), but real enforcement is your PAT's Unity Catalog permissions — use a token or service principal that can only read.

## Porting to Electron

The app was structured so the port is mostly packaging:

1. `npm i -D electron` and add a `main.js` that spawns `server.js` as a child process (or `require()`s it in the main process), waits for the port, then opens `new BrowserWindow().loadURL("http://127.0.0.1:4177")`.
2. Move `config.json` / `context-pack.json` paths to `app.getPath("userData")` so packaged builds are writable.
3. Replace the PAT flow with Databricks U2M OAuth (open the auth URL in a window, catch the redirect) and store tokens in `safeStorage`.
4. Bundle the model runtime as a sidecar (llama.cpp server binary spawned/killed with the app) instead of requiring a system Ollama install; keep the Ollama-compatible URL configurable so both work.
5. Auto-update: `electron-updater` against a manifest on CloudFront; context pack updates fetched separately by version on launch.

No frontend changes are required — it's a static bundle talking to localhost over relative paths.

## Upgrade path worth doing next

- [x] **Embeddings retrieval**: `nomic-embed-text` via Ollama, fused with the existing keyword score. Vectors live in a per-space JSON sidecar (`.genie/embeddings/<pack>.json`) scanned brute-force — at ~100 tables per space that's microseconds, so `sqlite-vec` would only buy a native dependency (compile on install, `electron-rebuild` per platform). Run `ollama pull nomic-embed-text`, then Context pack → Tables → Rebuild search index.
- [x] **Streaming**: SQL generation and the answer summary stream token-by-token into the statement card as the model produces them (`/api/chat` streams NDJSON events).
- [x] **Result charts**: line/bar/scatter over the result table, opened automatically when the question asks for a trend or chart.
- [ ] **Feedback loop**: a 👍 on a good answer should offer "save as example" into the pack — that's how the pack compounds.
