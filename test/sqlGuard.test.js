const test = require("node:test");
const assert = require("node:assert/strict");

const { checkReadOnly, isReadOnly, scan } = require("../lib/sqlGuard");

const blocked = (sql) => assert.equal(isReadOnly(sql), false, `should block: ${sql}`);
const allowed = (sql) => assert.equal(isReadOnly(sql), true, `should allow: ${sql} (${checkReadOnly(sql).reason})`);

test("guard: backslash-escaped quote cannot hide a mutation", () => {
  // Spark reads '\'' as one literal; a ''-only scanner thought the literal
  // continued and hid the DELETE.
  blocked(String.raw`WITH c AS (SELECT '\'' AS a) DELETE FROM main.gold.t WHERE '1' = '1'`);
  blocked(String.raw`WITH c AS (SELECT "\"" AS a) DELETE FROM main.gold.t WHERE "1" = "1"`);
});

test("guard: raw string literal cannot hide a mutation", () => {
  // In r'\' the backslash is literal, so the string ends at the second quote.
  blocked(String.raw`WITH c AS (SELECT r'\' AS a) DELETE FROM main.gold.t WHERE x = '1'`);
  // ...and a runtime without raw literals would read it the other way.
  blocked(String.raw`WITH c AS (SELECT r'\' x ' AS a) DELETE FROM main.gold.t --')`);
});

test("guard: nested comments cannot hide a mutation either way", () => {
  blocked("WITH c AS (SELECT 1 /* /* */ ' */ DELETE FROM main.gold.t --') SELECT 1");
  blocked("WITH c AS (SELECT 1 /* /* */ DELETE FROM main.gold.t */) SELECT 1");
});

test("guard: unterminated literals and comments are blocked", () => {
  assert.match(checkReadOnly("SELECT 'abc").reason, /unterminated string/);
  assert.match(checkReadOnly("SELECT 1 /* never closed").reason, /unterminated comment/);
  assert.match(checkReadOnly("SELECT `col FROM t").reason, /unterminated quoted identifier/);
});

test("guard: more than one statement is blocked; a trailing semicolon is fine", () => {
  assert.match(checkReadOnly("SELECT 1; SELECT 2").reason, /more than one statement/);
  allowed("SELECT 1;");
  allowed("SELECT 1 ;  \n");
});

test("guard: side-effecting functions are blocked", () => {
  assert.match(checkReadOnly("SELECT http_request(conn => 'c', method => 'GET', path => '/')").reason, /http_request/);
  blocked("SELECT reflect('java.lang.System', 'exit', 0)");
  blocked("SELECT java_method('java.lang.Runtime', 'getRuntime')");
  // ...but only as calls: a column that happens to share the name is fine
  allowed("SELECT reflect FROM main.gold.t");
});

test("guard: reports a readable reason", () => {
  assert.deepEqual(checkReadOnly("SELECT 1"), { ok: true });
  assert.match(checkReadOnly("DROP TABLE t").reason, /starts with DROP/);
  assert.match(checkReadOnly("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x").reason, /contains INSERT/);
  assert.match(checkReadOnly("   ").reason, /empty/);
});

test("guard: ordinary read queries still pass", () => {
  allowed("(SELECT 1) UNION ALL (SELECT 2)");
  allowed("SELECT name FROM t WHERE name = 'O''Brien'");
  allowed(String.raw`SELECT name FROM t WHERE name LIKE '%\_%'`);
  allowed(String.raw`SELECT 'C:\\path' AS p`);
  allowed(String.raw`SELECT brand FROM t WHERE brand = 'Levi\'s'`);
  allowed("SELECT `update` FROM t");                    // quoted identifier
  allowed("SELECT last_update, created_by FROM t");     // keyword inside a word
  allowed("SELECT * FROM t WHERE action = 'delete'");   // keyword inside a literal
  allowed("SELECT r FROM t WHERE color = 'red'");       // 'r' column next to a literal
  allowed("SELECT /*+ BROADCAST(d) */ f.a FROM f JOIN d ON f.k = d.k");
  allowed("-- top campaigns; do not delete\nSELECT 1");
  allowed("EXPLAIN SELECT 1");
  allowed("DESCRIBE TABLE main.gold.sales");
});

test("scan: strips literals and comments, keeps code", () => {
  const { code, error } = scan("SELECT 'a' AS x -- note\nFROM `t` /* c */ WHERE y = \"b\"");
  assert.equal(error, null);
  assert.equal(code.replace(/\s+/g, " ").trim(), "SELECT AS x FROM WHERE y =");
});
