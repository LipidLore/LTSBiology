// Unit tests of the physics section's data model (lib/physics-core.ts): the proposal format rules (shared cases with
// tools/physics_check.py in tests/physics_fixtures.json), catalogue building, status and filters. No network.
// Run: node --experimental-strip-types --no-warnings --test tests/physics.test.mjs   (Node 22.6+)
// Every problem object here is a clearly marked EXAMPLE, not a physics problem.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import {
  checkProposal, normTitle, buildCatalogue, statusOf, filterProblems, proposalTemplate, physicsBrief, VERIFY, VERIFY_KINDS, PHYSICS_FIELDS, ALLOWED_OUTCOMES,
  LIMITS, MAX_BYTES, KEYS_REQUIRED, KEYS_OPTIONAL,
} from "../lib/physics-core.ts";

const fx = JSON.parse(readFileSync(new URL("./physics_fixtures.json", import.meta.url), "utf8"));
const base = fx.cases.find((c) => c.name === "valid review proposal").obj;

test("proposal rules: the same errors as tools/physics_check.py on every shared case", () => {
  for (const c of fx.cases) assert.deepEqual(checkProposal(c.obj, c.filename, c.author), c.errors, c.name);
});

test("proposal rules: Python and TypeScript share one field vocabulary and one list of contracts", () => {
  const py = readFileSync(new URL("../tools/physics_check.py", import.meta.url), "utf8");
  const pyFields = py.match(/^FIELDS = \[([\s\S]*?)\]/m)[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepEqual(pyFields, [...PHYSICS_FIELDS]);
  const pyVerify = py.match(/^VERIFY = \[([^\]]*)\]/m)[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepEqual(pyVerify, VERIFY_KINDS);
  const rec = readFileSync(new URL("../tools/physics_record.py", import.meta.url), "utf8");
  const allowed = JSON.parse(rec.match(/^ALLOWED = (\{.*\})$/m)[1].replace(/'/g, '"'));
  assert.deepEqual(allowed, ALLOWED_OUTCOMES, "tools/physics_record.py ALLOWED = ALLOWED_OUTCOMES");
});

test("proposal rules: Python and TypeScript share the length limits, the size limit and the keys", () => {
  const py = readFileSync(new URL("../tools/physics_check.py", import.meta.url), "utf8");
  const lim = Object.fromEntries([...py.match(/^LIMITS = \{(.*)\}$/m)[1].matchAll(/"(\w+)": \((\d+), (\d+)\)/g)].map((m) => [m[1], [+m[2], +m[3]]]));
  assert.deepEqual(lim, Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, [...v]])));
  assert.equal(Number(py.match(/^MAX_BYTES = (\d+)$/m)[1]), MAX_BYTES);
  const list = (name) => py.match(new RegExp(`^${name} = \\[([^\\]]*)\\]`, "m"))[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepEqual(list("KEYS_REQUIRED"), [...KEYS_REQUIRED]);
  assert.deepEqual(list("KEYS_OPTIONAL"), [...KEYS_OPTIONAL]);
});

test("proposal rules: duplicates by id and by normalized title", () => {
  const known = { ids: new Set([base.id]), titles: new Set([normTitle(base.title)]) };
  assert.deepEqual(checkProposal(base, `${base.id}.json`, null, known), [
    `id ${base.id} is already used`, "a physics problem with the same title is already listed; search the physics section first",
  ]);
  assert.equal(normTitle("The $\\alpha$ problem"), "");
  assert.equal(normTitle("Ergodicity of the Fermi–Pasta–Ulam chain"), normTitle("ergodicity  fermi pasta ulam chain"));
});

test("proposal rules: the template is not a valid proposal until its placeholders are replaced", () => {
  const t = proposalTemplate("someone");
  const errs = checkProposal(t, `${t.id}.json`);
  assert.ok(errs.some((e) => e.startsWith("references:")), "the placeholder reference is not a link");
});

test("every contract says what is submitted, how it is checked and what acceptance means", () => {
  for (const k of VERIFY_KINDS) {
    for (const f of ["label", "deliverable", "check", "accepted", "outcome", "ceiling"]) assert.ok(VERIFY[k][f].length > 3, `${k}.${f}`);
    assert.ok(ALLOWED_OUTCOMES[k].includes(VERIFY[k].outcome));
  }
  assert.ok(!VERIFY_KINDS.includes("none"));
});

const example = (over = {}) => ({ ...base, ...over });
const res = (over = {}) => ({ problem: base.id, verify: "review", outcome: "reviewed", by: ["x"], pr: 1, date: "2026-01-01", summary: "s", ...over });

test("status: only a signed-off Lean proof settles; a review finding flags; mismatched results are ignored", () => {
  assert.equal(statusOf(example(), [res()], []), "open");
  const lean = example({ verify: "lean" });
  assert.equal(statusOf(lean, [res({ verify: "lean", outcome: "proved" })], []), "open");
  assert.equal(statusOf(lean, [res({ verify: "lean", outcome: "proved", signed_off: true })], []), "settled");
  assert.equal(statusOf(lean, [res({ verify: "lean", outcome: "disproved", signed_off: true })], []), "settled");
  // a "proved" outcome recorded on a review contract never settles anything
  assert.equal(statusOf(example(), [res({ outcome: "proved", signed_off: true })], []), "open");
  assert.equal(statusOf(lean, [res({ verify: "review", outcome: "proved", signed_off: true })], []), "open");
  assert.equal(statusOf(example(), [], [{ problem: base.id, finding: "settled", issue: 1, date: "2026-01-01", note: "n", by: [] }]), "flagged");
});

test("catalogue: invalid and misnamed files are skipped; results attach to their problem", () => {
  const b = example({ id: "example-fixture-two", title: "EXAMPLE ONLY: second fixture", year: 2001, verify: "certified", quantity: "EXAMPLE ONLY: placeholder quantity", fields: ["Cosmology"] });
  const files = {
    "/content/physics/problems/example-fixture-problem.json": example({ year: 1999 }),
    "/content/physics/problems/example-fixture-two.json": b,
    "/content/physics/problems/wrong-name.json": example(),
    "/content/physics/problems/bad.json": { id: "bad" },
  };
  const cat = buildCatalogue(files, [res(), res({ problem: "example-fixture-two", verify: "certified", outcome: "certified" })], []);
  assert.deepEqual(cat.map((p) => p.id), ["example-fixture-two", "example-fixture-problem"], "newest first");
  assert.equal(cat[1].results.length, 1);
  assert.equal(cat[0].results[0].outcome, "certified");
  assert.deepEqual(filterProblems(cat, { verify: "certified" }).map((p) => p.id), ["example-fixture-two"]);
  assert.deepEqual(filterProblems(cat, { field: "Cosmology" }).map((p) => p.id), ["example-fixture-two"]);
  assert.deepEqual(filterProblems(cat, { q: "second FIXTURE" }).map((p) => p.id), ["example-fixture-two"]);
  assert.equal(filterProblems(cat, { verify: "bogus", field: "Astrology" }).length, 2, "unknown filter values are ignored");
  assert.equal(filterProblems(cat, { q: "nothing-matches-this" }).length, 0);
  // malformed result and review entries are dropped instead of breaking the page
  const bad = buildCatalogue(files, [res({ by: "x" }), res({ pr: "1" }), null], [{ problem: base.id, finding: "maybe", issue: 1, date: "d", note: "n", by: [] }]);
  assert.equal(bad.find((p) => p.id === base.id).results.length, 0);
  assert.equal(bad.find((p) => p.id === base.id).status, "open");
});

test("the repository's physics catalogue is valid and was not seeded", () => {
  const dir = new URL("../content/physics/problems/", import.meta.url);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  for (const f of files) assert.deepEqual(checkProposal(JSON.parse(readFileSync(new URL(f, dir), "utf8")), f), [], f);
  assert.ok(files.every((f) => !f.startsWith("example")));
  const results = JSON.parse(readFileSync(new URL("../content/physics/results.json", import.meta.url), "utf8")).results;
  const reviews = JSON.parse(readFileSync(new URL("../content/physics/reviews.json", import.meta.url), "utf8")).reviews;
  assert.ok(Array.isArray(results) && Array.isArray(reviews));
});

test("agent brief: says what to submit for the contract, and never more than it allows", () => {
  for (const verify of VERIFY_KINDS) {
    const p = { ...example({ verify, ...(verify === "certified" || verify === "reproducible" ? { quantity: "EXAMPLE ONLY: placeholder quantity" } : {}) }), results: [], reviews: [], status: "open" };
    const t = physicsBrief(p, "https://site.example", "https://github.com/o/r");
    assert.ok(t.startsWith(`PHYSICS PROBLEM ${base.id}:`));
    assert.ok(t.includes(`"Physics result: ${base.id}"`));
    assert.ok(t.includes(`VERIFICATION CONTRACT: ${verify}`));
    assert.ok(!/\n\n\n/.test(t), "no double blank lines");
    if (verify === "lean") assert.ok(t.includes(`physics/statements/${base.id}.lean`));
    else assert.ok(t.includes(`evidence/physics/${base.id}/`));
    assert.equal(t.includes("QUANTITY TO COMPUTE"), verify === "certified" || verify === "reproducible");
  }
});
