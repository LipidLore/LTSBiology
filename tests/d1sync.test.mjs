// Unit tests of the incremental D1 catalogue import (scripts/d1sync.mjs) against a local SQLite database: no network,
// no Cloudflare. An incremental import must leave the database exactly as a full import of the same file would, as
// far as the site's queries can tell (lib/d1.ts: rows by key, FTS5 MATCH ordered by bm25).
// Run: node --no-warnings --test tests/d1sync.test.mjs   (Node 22.13+, for node:sqlite)
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { splitStatements, parseInsert, classify, diff, sync, packRequests } from "../scripts/d1sync.mjs";

// ---- fixtures: the same statements as scripts/build_data.mjs writes, for a handful of rows --------------------
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const PART = 40; // build_data splits at 12,000 characters; small here so that part counts change
const parts = (s) => { const out = []; for (let i = 0; i < s.length || i === 0; i += PART) out.push(s.slice(i, i + PART)); return out; };
const FTS_DDL = "CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, title, statement, decl, extra, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3 4');";

function coreSql(problems, files, version, ftsDdl = FTS_DDL) {
  const out = [
    "DROP TABLE IF EXISTS problem;", "DROP TABLE IF EXISTS fts;", "DROP TABLE IF EXISTS upstream_file;",
    "CREATE TABLE problem (id TEXT NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, part));",
    ftsDdl,
    "CREATE TABLE upstream_file (path TEXT NOT NULL, part INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (path, part));",
    "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);",
  ];
  for (const p of problems) {
    parts(JSON.stringify({ statement: p.statement })).forEach((s, i) => out.push(`INSERT INTO problem VALUES (${q(p.id)}, ${i}, ${q(s)});`));
    out.push(`INSERT INTO fts (id, title, statement, decl, extra) VALUES (${q(p.id)}, ${q(p.title)}, ${q(p.statement)}, ${q(p.decl ?? "")}, ${q(p.extra ?? "")});`);
  }
  for (const [path, content] of Object.entries(files)) parts(content).forEach((s, i) => out.push(`INSERT INTO upstream_file VALUES (${q(path)}, ${i}, ${q(s)});`));
  out.push(`INSERT OR REPLACE INTO meta VALUES ('version', ${q(version)});`);
  return out.join("\n") + "\n";
}

function moSql(questions, buckets, version) {
  const out = [
    "DROP TABLE IF EXISTS mo_detail;", "DROP TABLE IF EXISTS mo_fts;", "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);",
    "CREATE TABLE mo_detail (b INTEGER PRIMARY KEY, data TEXT NOT NULL);",
    "CREATE VIRTUAL TABLE mo_fts USING fts5(title, statement, extra, content = '', columnsize = 0, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3 4');",
  ];
  const by = new Map();
  for (const m of questions) { const b = m.qid % buckets; if (!by.has(b)) by.set(b, {}); by.get(b)[`mo-${m.qid}`] = { statement: m.statement }; }
  for (const [b, obj] of by) out.push(`INSERT INTO mo_detail VALUES (${b}, ${q(JSON.stringify(obj))});`);
  for (const m of questions) out.push(`INSERT INTO mo_fts (rowid, title, statement, extra) VALUES (${m.qid}, ${q(m.title)}, ${q(m.statement)}, ${q(m.extra)});`);
  out.push(`INSERT OR REPLACE INTO meta VALUES ('version_mo', ${q(version)});`);
  return out.join("\n") + "\n";
}

// rows that never change, as most of the catalogue between two deploys
const FILL = Array.from({ length: 40 }, (_, i) => ({ id: `oeis.a${1000 + i}`, title: `OEIS A${1000 + i} conjecture`, statement: `Is sequence A${1000 + i} eventually periodic? Primes ${i}.`, extra: "OEIS number theory" }));
const MFILL = Array.from({ length: 40 }, (_, i) => ({ qid: 1000 + i, title: `Question ${i} on prime graphs`, statement: `Text ${i} about colourings and primes.`, extra: "MathOverflow co.combinatorics" }));
const P1 = [
  ...FILL,
  { id: "erdos.1", title: "Erdős primes in progressions", statement: "Every set of naturals with divergent reciprocal sum contains arbitrarily long arithmetic progressions; it's open.", decl: "Erdos1 main", extra: "Erdős Problems number theory erdos 1" },
  { id: "erdos.1.variants.a", title: "Erdős primes in progressions", statement: "Variant; same title on purpose (bm25 ties).", decl: "Erdos1 variants a", extra: "Erdős Problems" },
  { id: "collatz", title: "Collatz conjecture", statement: "Does 3n+1 always reach 1?", extra: "Wikipedia dynamics" },
  { id: "goldbach", title: "Goldbach's conjecture", statement: "Every even integer greater than 2 is a sum of two primes; semicolons; and 'quotes'.", extra: "Wikipedia number theory" },
  { id: "twin", title: "Twin prime conjecture", statement: "Infinitely many primes p with p+2 prime.", extra: "Wikipedia number theory" },
];
const F1 = { "FormalConjectures/A.lean": "theorem a : True := trivial -- a long enough file to take two parts", "FormalConjectures/B.lean": "def b := 1" };
const P2 = [
  ...FILL,
  { ...P1[40], statement: "Short now." },                                     // changed: fewer parts
  P1[41],                                                                     // unchanged
  { ...P1[42], title: "Collatz (3n+1) conjecture" },                          // changed: title only (fts)
  // goldbach removed
  P1[44],
  { id: "legendre", title: "Legendre's conjecture", statement: "A prime between consecutive squares, for every n; a statement long enough for two parts.", extra: "Wikipedia number theory primes" },
];
const F2 = { "FormalConjectures/A.lean": "theorem a : True := trivial", "FormalConjectures/C.lean": "def c := 2" };
const M1 = [
  ...MFILL,
  { qid: 101, title: "Prime gaps and sieves", statement: "Bounded gaps between primes?", extra: "MathOverflow nt.number-theory" },
  { qid: 202, title: "Graph colouring of planar graphs", statement: "Four colours, a proof without computers?", extra: "MathOverflow co.combinatorics" },
  { qid: 303, title: "Riemann zeta zeros", statement: "Simple zeros of zeta?", extra: "MathOverflow nt.number-theory" },
  { qid: 404, title: "Primes in short intervals", statement: "Primes between x and x + x^0.5?", extra: "MathOverflow nt.number-theory" },
];
const M2 = [
  ...MFILL,
  M1[40],
  { ...M1[41], statement: "Four colours: a human-readable proof?" },          // changed
  // 303 removed (formalized: moved to the core tables)
  M1[43],
  { qid: 505, title: "Prime factors of Fermat numbers", statement: "Are Fermat numbers squarefree?", extra: "MathOverflow nt.number-theory" },
];

// ---- a SQLite database behind the interface sync() expects ---------------------------------------------------
function sqliteDb() {
  const d = new DatabaseSync(":memory:");
  const run = (stmts) => { let n = 0; for (const s of stmts) n += Number(d.prepare(s).run().changes); return n; };
  return {
    d,
    query: async (sql, params = []) => d.prepare(sql).all(...params),
    exec: async (stmts) => run(stmts),
    importFull: async (stmts) => run(stmts),
  };
}

const CORE_QUERIES = ['"erdo"*', '"prime"*', '"co"*', '"conjecture"*', '"prime"* AND "numb"*', '"collatz"* OR "legendre"*', '"3n"*'];
const MO_QUERIES = ['"prime"*', '"pr"*', '"graph"*', '"zeta"*', '"four"* AND "colours"*', '"fermat"*'];

/** What the site can see: rows by key, and search results in bm25 order with their scores. */
function snapshot(d, part) {
  const all = (s, ...p) => d.prepare(s).all(...p).map((r) => ({ ...r }));
  if (part === "core") {
    return {
      problem: all("SELECT id, part, data FROM problem ORDER BY id, part"),
      upstream: all("SELECT path, part, content FROM upstream_file ORDER BY path, part"),
      fts: all("SELECT id, title, statement, decl, extra FROM fts ORDER BY id"),
      search: CORE_QUERIES.map((m) => all("SELECT id, round(bm25(fts, 0.0, 4.0, 1.0, 2.0, 1.5), 9) AS s FROM fts WHERE fts MATCH ? ORDER BY bm25(fts, 0.0, 4.0, 1.0, 2.0, 1.5), id LIMIT 2000", m)),
      meta: all("SELECT k, v FROM meta ORDER BY k"),
    };
  }
  return {
    detail: all("SELECT b, data FROM mo_detail ORDER BY b"),
    search: MO_QUERIES.map((m) => all("SELECT rowid AS n, round(bm25(mo_fts, 4.0, 1.0, 1.5), 9) AS s FROM mo_fts WHERE mo_fts MATCH ? ORDER BY bm25(mo_fts, 4.0, 1.0, 1.5), rowid LIMIT 2000", m)),
    meta: all("SELECT k, v FROM meta ORDER BY k"),
  };
}
const manifest = (d) => d.prepare("SELECT part, k, h FROM sync_manifest ORDER BY part, k").all().map((r) => ({ ...r }));

// ---- parsing ---------------------------------------------------------------------------------------------------
test("split: ';' and quotes inside strings do not split", () => {
  const s = splitStatements("INSERT INTO t VALUES ('a;b', 'it''s; fine');\nINSERT INTO t VALUES ('x\ny');\n");
  assert.deepEqual(s, ["INSERT INTO t VALUES ('a;b', 'it''s; fine');", "INSERT INTO t VALUES ('x\ny');"]);
  assert.throws(() => splitStatements("INSERT INTO t VALUES ('open;"));
});

test("parseInsert: literals kept verbatim, anything else refused", () => {
  assert.deepEqual(parseInsert("INSERT INTO problem VALUES ('a''b', 0, '{\"x\":\"(1, 2)\"}');"), { table: "problem", cols: null, vals: ["'a''b'", "0", "'{\"x\":\"(1, 2)\"}'"] });
  assert.deepEqual(parseInsert("INSERT INTO mo_fts (rowid, title, statement, extra) VALUES (7, 't', 's', NULL);").vals, ["7", "'t'", "'s'", "NULL"]);
  assert.equal(parseInsert("INSERT INTO problem VALUES ('a', lower('b'), 'c');"), null);
  assert.equal(parseInsert("INSERT INTO problem SELECT * FROM x;"), null);
  assert.equal(parseInsert("INSERT INTO problem VALUES ('a', 0, 'c'); DROP TABLE x;"), null);
});

test("classify: keys, version trailer, schema hash, unknown tables", () => {
  const c = classify(splitStatements(coreSql(P1, F1, "v1")), "core");
  assert.equal(c.trailer.length, 1);
  assert.ok(c.rows.has(JSON.stringify(["problem", "'collatz'", "0"])));
  assert.ok(c.rows.has(JSON.stringify(["fts", "'goldbach'"])));
  assert.ok(c.rows.has(JSON.stringify(["upstream_file", "'FormalConjectures/A.lean'", "1"])));
  // same schema whatever the rows; another FTS definition (say, without prefix indexes) is another schema
  assert.equal(classify(splitStatements(coreSql(P2, F2, "v2")), "core").schema, c.schema);
  assert.notEqual(classify(splitStatements(coreSql(P1, F1, "v1", FTS_DDL.replace(", prefix = '2 3 4'", ""))), "core").schema, c.schema);
  assert.throws(() => classify(["INSERT INTO other VALUES (1);"], "core"), /not part of core/);
  assert.throws(() => classify(["INSERT INTO mo_detail VALUES (1, 'x');"], "core"), /not part of core/);
  assert.throws(() => classify(["UPDATE problem SET data = 'x';"], "core"), /unrecognised/);
  assert.throws(() => classify(["INSERT INTO problem VALUES ('a', 0, 'x');", "INSERT INTO problem VALUES ('a', 0, 'y');"], "core"), /duplicate/);
});

test("diff: new, changed and removed rows", () => {
  const rows = new Map([["a", { h: "1" }], ["b", { h: "2" }], ["c", { h: "3" }]]);
  assert.deepEqual(diff(new Map([["a", "1"], ["b", "x"], ["d", "4"]]), rows), { add: ["c"], change: ["b"], remove: ["d"] });
});

test("packRequests: groups never split, size bounded", () => {
  const g = [["a".repeat(50), "b".repeat(50)], ["c".repeat(50)], ["d".repeat(120)]];
  assert.deepEqual(packRequests(g, 160).map((r) => r.length), [3, 1]);
});

// ---- end to end ------------------------------------------------------------------------------------------------
for (const [part, v1, v2] of [["core", coreSql(P1, F1, "v1"), coreSql(P2, F2, "v2")], ["mo", moSql(M1, 3, "m1"), moSql(M2, 3, "m2")]]) {
  test(`${part}: an incremental import leaves what a full import leaves`, async () => {
    const inc = sqliteDb();
    const r1 = await sync(inc, part, v1);
    assert.equal(r1.mode, "full");
    assert.equal(r1.reason, "no manifest yet");
    const same = await sync(inc, part, v1);
    assert.equal(same.mode, "incremental");
    assert.equal(same.add + same.change + same.remove, 0);
    const r2 = await sync(inc, part, v2);
    assert.equal(r2.mode, "incremental");
    assert.ok(r2.add > 0 && r2.change > 0 && r2.remove > 0, JSON.stringify(r2));

    const fresh = sqliteDb();
    const f = await sync(fresh, part, v2, { full: true });
    assert.equal(f.mode, "full");
    assert.deepEqual(snapshot(inc.d, part), snapshot(fresh.d, part));
    assert.deepEqual(manifest(inc.d), manifest(fresh.d));
    assert.ok(r2.writes < f.writes, `incremental ${r2.writes} rows, full ${f.writes}`);
    const hits = snapshot(inc.d, part).search.flat().map((r) => r.id ?? r.n);
    if (part === "mo") {
      inc.d.exec("INSERT INTO mo_fts (mo_fts) VALUES ('integrity-check');"); // throws if the index lost track of a row
      assert.ok(hits.includes(505) && !hits.includes(303));
    } else {
      assert.ok(hits.includes("legendre") && !hits.includes("goldbach"));
    }
  });

  test(`${part}: a run that stops after any statement is finished by the next one`, async () => {
    // D1 may run a request's statements one by one: stop after each possible statement, then run again
    for (let stopAt = 0; ; stopAt++) {
      const inc = sqliteDb();
      await sync(inc, part, v1);
      let n = 0;
      const exec = async (stmts) => { let w = 0; for (const s of stmts) { if (n++ === stopAt) throw new Error("network down"); w += await inc.exec([s]); } return w; };
      const stopped = await sync({ ...inc, exec }, part, v2).then(() => false, () => true);
      const r = await sync(inc, part, v2);
      assert.equal(r.mode, "incremental");
      const fresh = sqliteDb();
      await sync(fresh, part, v2, { full: true });
      assert.deepEqual(snapshot(inc.d, part), snapshot(fresh.d, part), `stopped after ${stopAt} statements`);
      assert.deepEqual(manifest(inc.d), manifest(fresh.d));
      if (part === "mo") inc.d.exec("INSERT INTO mo_fts (mo_fts) VALUES ('integrity-check');");
      if (!stopped) break; // every statement of the plan has been a stopping point
    }
  });
}

test("fallbacks: forced, schema change, manifest out of step, unreadable file", async () => {
  const db = sqliteDb();
  await sync(db, "core", coreSql(P1, F1, "v1"));
  assert.equal((await sync(db, "core", coreSql(P2, F2, "v2"), { full: true })).reason, "asked for");
  // dropping the prefix indexes is a schema change: full import
  const noPrefix = coreSql(P2, F2, "v3", FTS_DDL.replace(", prefix = '2 3 4'", ""));
  assert.equal((await sync(db, "core", noPrefix)).reason, "schema or importer changed");
  assert.equal((await sync(db, "core", noPrefix)).mode, "incremental");
  // a row written behind the importer's back
  db.d.exec("INSERT INTO problem VALUES ('stray', 0, '{}');");
  assert.match((await sync(db, "core", noPrefix)).reason, /out of step with problem/);
  // a statement the importer does not know: the old full import, and no manifest is trusted afterwards
  const odd = coreSql(P2, F2, "v4").replace("INSERT OR REPLACE INTO meta", "INSERT INTO problem SELECT 'x', 0, '{}';\nINSERT OR REPLACE INTO meta");
  const r = await sync(db, "core", odd);
  assert.equal(r.mode, "full");
  assert.match(r.reason, /unreadable/);
  assert.equal(db.d.prepare("SELECT count(*) AS n FROM meta WHERE k = 'sync_core'").get().n, 0);
  assert.equal((await sync(db, "core", coreSql(P2, F2, "v5"))).reason, "no manifest yet");
});

test("most rows replaced: full import instead", async () => {
  const db = sqliteDb();
  await sync(db, "core", coreSql(P1, F1, "v1"));
  const renamed = P1.map((p) => ({ ...p, id: p.id + ".v2" }));
  assert.equal((await sync(db, "core", coreSql(renamed, { "Other.lean": "x" }, "v2"))).reason, "most rows changed");
});

test("dry run: nothing written", async () => {
  const db = sqliteDb();
  await sync(db, "mo", moSql(M1, 3, "m1"));
  const before = snapshot(db.d, "mo");
  const r = await sync(db, "mo", moSql(M2, 3, "m2"), { dryRun: true });
  assert.equal(r.mode, "incremental");
  assert.ok(r.estimate > 0);
  assert.deepEqual(snapshot(db.d, "mo"), before);
});
