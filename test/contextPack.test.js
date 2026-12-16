const test = require("node:test");
const assert = require("node:assert/strict");

const { mergeSyncedTables } = require("../lib/contextPack");

test("mergeSyncedTables: preserves human descriptions and synonyms on re-sync", () => {
  const pack = {
    tables: [{
      full_name: "c.s.t",
      description: "hand-written grain note",
      synonyms: ["media perf"],
      columns: [{ name: "spend", type: "double", comment: "human comment" }]
    }],
    relationships: [], examples: []
  };
  const synced = [{
    full_name: "c.s.t",
    description: "uc comment (should not win)",
    columns: [{ name: "spend", type: "double", comment: "" }]
  }];

  const merged = mergeSyncedTables(pack, synced);
  const t = merged.tables.find((x) => x.full_name === "c.s.t");
  assert.equal(t.description, "hand-written grain note");
  assert.deepEqual(t.synonyms, ["media perf"]);
  // Fresh sync had no comment, so the prior human column comment is retained.
  assert.equal(t.columns[0].comment, "human comment");
});

test("mergeSyncedTables: fresh UC column comment wins over stale local one", () => {
  const pack = {
    tables: [{
      full_name: "c.s.t", description: "", synonyms: [],
      columns: [{ name: "spend", type: "double", comment: "stale" }]
    }],
    relationships: [], examples: []
  };
  const synced = [{
    full_name: "c.s.t", description: "",
    columns: [{ name: "spend", type: "double", comment: "fresh from UC" }]
  }];

  const merged = mergeSyncedTables(pack, synced);
  assert.equal(merged.tables[0].columns[0].comment, "fresh from UC");
});

test("mergeSyncedTables: adds brand-new tables", () => {
  const pack = { tables: [], relationships: [], examples: [] };
  const synced = [{ full_name: "c.s.new", description: "d", columns: [] }];
  const merged = mergeSyncedTables(pack, synced);
  assert.equal(merged.tables.length, 1);
  assert.equal(merged.tables[0].full_name, "c.s.new");
});

/* ----------------------------------------------------------- normalizePack */

const { normalizePack } = require("../lib/contextPack");

test("normalizePack: fills optional fields so the agent can rely on them", () => {
  const out = normalizePack({ tables: [{ full_name: "a.b.c" }] });
  assert.deepEqual(out.tables[0], { full_name: "a.b.c", description: "", synonyms: [], columns: [] });
  assert.deepEqual(out.examples, []);
  assert.deepEqual(out.relationships, []);
  assert.equal(out.name, "Untitled context pack");
  assert.equal(out.instructions, "");
});

test("normalizePack: keeps unknown keys and accepts comma-separated synonyms", () => {
  const out = normalizePack({
    owner: "data-team",
    tables: [{ full_name: "a.b.c", synonyms: "ad spend, media cost", tags: ["gold"], columns: [{ name: "x", pii: true }] }]
  });
  assert.equal(out.owner, "data-team");
  assert.deepEqual(out.tables[0].synonyms, ["ad spend", "media cost"]);
  assert.deepEqual(out.tables[0].tags, ["gold"]);
  assert.deepEqual(out.tables[0].columns[0], { name: "x", pii: true, type: "", comment: "" });
});

test("normalizePack: rejects wrong shapes with a path to the problem", () => {
  assert.throws(() => normalizePack([]), /must be a JSON object/);
  assert.throws(() => normalizePack({ tables: {} }), /tables must be a list/);
  assert.throws(() => normalizePack({ tables: [{ full_name: "a.b.c", columns: "x" }] }), /tables\[0\] \(a\.b\.c\)\.columns must be a list/);
  assert.throws(() => normalizePack({ tables: [{ full_name: "a.b.c", columns: [{ type: "int" }] }] }), /columns\[0\]\.name is required/);
  assert.throws(() => normalizePack({ tables: [{ description: "no name" }] }), /tables\[0\]\.full_name is required/);
  assert.throws(() => normalizePack({ examples: [{ question: "q" }] }), /examples\[0\]\.sql is required/);
  assert.throws(() => normalizePack({ tables: [{ full_name: "a.b.c" }, { full_name: "A.B.C" }] }), /appears more than once/);
  assert.throws(() => normalizePack({ instructions: 42 }), /instructions must be text/);
});

test("normalizePack: reports several problems at once, capped", () => {
  const bad = { examples: Array.from({ length: 8 }, () => ({})) };
  assert.throws(() => normalizePack(bad), (e) => /and \d+ more/.test(e.message));
});
