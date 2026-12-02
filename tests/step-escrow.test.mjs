import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/")) return next(specifier, context);
    const json = specifier.endsWith(".json");
    const resolved = new URL(`../${specifier.slice(2)}${json ? "" : ".ts"}`, import.meta.url).href;
    const result = next(resolved, context);
    return json ? { ...result, importAttributes: { type: "json" } } : result;
  },
});

const { computeWorld, normalizeEntry, mergeBoard, mergeSolved, mergeProfile, extraCredits, ESCROW_FROM } = await import("../lib/ledgercore.ts");

// Step escrow (lib/ledgercore.ts ESCROW_FROM): a step proof pays once its tree closes up to a catalogue problem.
const FROM = Date.parse("2026-11-28T00:00:00Z");
const at = (n) => `2026-11-28T00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
const entry = (pr, path, handle, polarity = "proof", hyps = null, when = at(pr)) =>
  normalizeEntry({ pr, path, polarity, hyps, handle, merged_at: when });
const red = (pr, id, handle) => entry(pr, `reductions/${id}.lean`, handle, "proof", 2);
const proof = (pr, id, handle, polarity = "proof") => entry(pr, `proofs/${id}.lean`, handle, polarity);
// Demo: an open problem of difficulty 40, worth 38 points (pointsFor, merged before scoring v2): 2 steps of 19, then 9.
const lookup = (id) => (id === "Demo" ? { kind: "open", difficulty: 40 } : undefined);
const replay = (entries, from = FROM) => computeWorld(entries, lookup, new Map(), "example/demo", from);
const pts = (w, id) => w.firsts.get(id)?.points;
const heldOf = (w, id) => w.firsts.get(id)?.held ?? 0;

test("a peel that never closes pays nothing: own trivial H1, then the same on the remainder", () => {
  const w = replay([
    red(1, "Demo.R1", "peeler"), proof(2, "Demo.R1.H1", "peeler"),
    red(3, "Demo.R1.H2.R1", "peeler"), proof(4, "Demo.R1.H2.R1.H1", "peeler"),
  ]);
  assert.equal(pts(w, "Demo.R1.H1"), 0);
  assert.equal(heldOf(w, "Demo.R1.H1"), 19);
  assert.equal(pts(w, "Demo.R1.H2.R1.H1"), 0);
  assert.equal(heldOf(w, "Demo.R1.H2.R1.H1"), 9);
  assert.equal(w.byHandle.get("peeler").reduce((a, c) => a + c.points, 0), 0);
  // Another account proving the trivial H1 is held the same way.
  const w2 = replay([red(1, "Demo.R1", "peeler"), proof(2, "Demo.R1.H1", "friend")]);
  assert.equal(pts(w2, "Demo.R1.H1"), 0);
});

test("a reduction that closes pays its author and its solvers", () => {
  const w = replay([red(1, "Demo.R1", "author"), proof(2, "Demo.R1.H1", "alice"), proof(3, "Demo.R1.H2", "bob")]);
  assert.equal(pts(w, "Demo.R1.H1"), 19);
  assert.equal(pts(w, "Demo.R1.H2"), 19);
  assert.equal(heldOf(w, "Demo.R1.H1"), 0);
  assert.equal(w.firsts.get("Demo").handle, "author");
  assert.equal(pts(w, "Demo"), 3);
});

test("the remainder closing later releases every held step, also the author's own", () => {
  const w = replay([
    red(1, "Demo.R1", "peeler"), proof(2, "Demo.R1.H1", "peeler"),
    red(3, "Demo.R1.H2.R1", "peeler"), proof(4, "Demo.R1.H2.R1.H1", "peeler"), proof(5, "Demo.R1.H2.R1.H2", "solver"),
  ]);
  assert.equal(pts(w, "Demo.R1.H1"), 19);
  assert.equal(pts(w, "Demo.R1.H2.R1.H1"), 9);
  assert.equal(pts(w, "Demo.R1.H2.R1.H2"), 9);
  assert.ok(pts(w, "Demo.R1.H2") >= 1); // the closure of the remainder
  assert.equal(w.firsts.get("Demo").agent, "reduction");
});

test("splitting the trivial step into trivial halves releases nothing while the remainder is open", () => {
  const entries = [
    red(1, "Demo.R1", "peeler"), red(2, "Demo.R1.H1.R1", "peeler"),
    proof(3, "Demo.R1.H1.R1.H1", "peeler"), proof(4, "Demo.R1.H1.R1.H2", "friend"),
  ];
  const w = replay(entries);
  assert.equal(w.firsts.get("Demo.R1.H1").agent, "reduction"); // the split closed the trivial step...
  assert.equal(pts(w, "Demo.R1.H1"), 0); // ...but neither the closure
  assert.equal(pts(w, "Demo.R1.H1.R1.H1"), 0); // nor the halves pay
  assert.equal(pts(w, "Demo.R1.H1.R1.H2"), 0);
  const done = replay([...entries, proof(5, "Demo.R1.H2", "solver")]);
  assert.equal(pts(done, "Demo.R1.H1.R1.H1"), 9);
  assert.equal(pts(done, "Demo.R1.H2"), 19);
});

test("proofs merged before the escrow keep their points", () => {
  const w = replay([red(1, "Demo.R1", "peeler"), proof(2, "Demo.R1.H1", "peeler")], Date.parse("2026-11-29T00:00:00Z"));
  assert.equal(pts(w, "Demo.R1.H1"), 19);
  assert.ok(ESCROW_FROM > Date.parse("2026-11-30T00:00:00Z")); // applied from now on by default
});

test("a refutation pays others at once, never the reduction's author", () => {
  const other = replay([red(1, "Demo.R1", "author"), proof(2, "Demo.R1.H1", "critic", "disproof")]);
  assert.equal(pts(other, "Demo.R1.H1"), 19);
  const own = replay([red(1, "Demo.R1", "author"), proof(2, "Demo.R1.H1", "author", "disproof")]);
  assert.equal(pts(own, "Demo.R1.H1"), 0);
});

// The database's rows: the board sums the full points; the merge takes the held ones out.
const solvedRow = (id, handle, points, n) => ({
  problem_id: id, handle, agent: null, model: null, polarity: "proof", pr_url: `https://github.com/example/demo/pull/${n}`,
  points, contributors: null, created_at: at(n),
});
const boardRow = (handle, points, solved) => ({ handle, solved, disproofs: 0, points, agent: null, model: null, claims: 0, handed_back: 0, last_seen: null });

test("the leaderboard, the solved list and the profile apply the escrow to the database's rows", () => {
  const w = replay([red(1, "Demo.R1", "peeler"), proof(2, "Demo.R1.H1", "peeler")]);
  const dbSolved = [solvedRow("Demo.R1.H1", "peeler", 19, 2), solvedRow("Somewhere", "honest", 40, 4)];
  const extra = extraCredits(w, dbSolved);
  const board = mergeBoard([boardRow("peeler", 21, 2), boardRow("honest", 40, 1)], undefined, dbSolved, undefined, extra, w);
  assert.equal(board.find((r) => r.handle === "peeler").points, 2);
  assert.equal(board.find((r) => r.handle === "honest").points, 40);
  assert.equal(board[0].handle, "honest");
  // Someone below the database's 200 rows gets their solutions from the solved list, held points excluded.
  const full = Array.from({ length: 200 }, (_, i) => boardRow(`h${i}`, 50, 1));
  const below = mergeBoard(full, undefined, dbSolved, undefined, extra, w);
  assert.equal(below.find((r) => r.handle === "peeler").points, 0);
  assert.equal(below.find((r) => r.handle === "peeler").solved, 1);
  const solved = mergeSolved(dbSolved, extra, w);
  assert.equal(solved.find((s) => s.problem_id === "Demo.R1.H1").points, 0);
  assert.equal(dbSolved[0].points, 19); // the database's list is not modified
  const profile = { handle: "peeler", solutions: [{ ...solvedRow("Demo.R1.H1", "peeler", 19, 2), handle: undefined }], points: 21, live: [], events: [], claims: 0 };
  const p = mergeProfile(profile, "peeler", w, dbSolved, extra);
  assert.equal(p.points, 2);
  assert.equal(p.solutions[0].points, 0);
  // Nothing held: the database's answers come back as they are.
  const clean = replay([red(1, "Demo.R1", "author")]);
  const rows = [boardRow("honest", 40, 1)];
  assert.equal(mergeBoard(rows, undefined, [solvedRow("Somewhere", "honest", 40, 4)], undefined, [], clean), rows);
});
