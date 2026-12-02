// A04: catalogue validator, coverage and seed-mapping assertions (offline, no network).
// Run: npx tsx tests/unit/A04/catalogue.smoke.ts
// Negative fixtures only use benign placeholder strings (never real hazardous-agent or protocol text).
import { CATALOGUE_TARGETS, COLLECTIONS, DISCIPLINES, validateCitation } from "../../../lib/contracts";
import { buildSeedItems, loadCatalogue, toSeedItem, validateAgainstSchema, validateCatalogue, type CatalogueProblem, type Loaded } from "../../../scripts/catalogue/lib";
import { seedItems } from "../../../scripts/catalogue/seed";

let fails = 0, passes = 0;
const t = (name: string, cond: boolean, extra = "") => { if (cond) passes++; else { fails++; console.log("FAIL", name, extra); } };
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const withProblems = (L: Loaded, f: (ps: CatalogueProblem[]) => void): Loaded => {
  const c = clone(L); f(c.problems.map((x) => x.problem)); return c;
};
const mutated = (f: (p: CatalogueProblem[]) => void) => validateCatalogue(withProblems(loaded, f), { checkManifest: false });

const loaded = loadCatalogue();
const R = validateCatalogue(loaded);

// ---- the shipped catalogue passes everything
t("catalogue validates", R.ok, R.errors.slice(0, 3).join(" | "));
t("no warnings", R.warnings.length === 0, R.warnings.slice(0, 3).join(" | "));
t(`>= ${CATALOGUE_TARGETS.MIN_PROBLEMS} problems`, R.stats.problems >= CATALOGUE_TARGETS.MIN_PROBLEMS, String(R.stats.problems));
t("ids unique", R.stats.unique_ids === R.stats.problems);
t("slugs unique", R.stats.unique_slugs === R.stats.problems);
t("all 28 top-level disciplines covered", R.stats.top_level_disciplines === 28 && R.stats.top_level_disciplines_covered === 28, R.stats.uncovered_top_level.join(","));
t(`>= ${CATALOGUE_TARGETS.MIN_DISCIPLINES_WITH_PROBLEMS} disciplines with primary problems`, R.stats.disciplines_with_primary_problems >= CATALOGUE_TARGETS.MIN_DISCIPLINES_WITH_PROBLEMS);
t("atherosclerosis collection >= 20", (R.stats.collection_counts["atherosclerosis"] ?? 0) >= 20, String(R.stats.collection_counts["atherosclerosis"]));
t("no safety-flagged problems", R.stats.safety_flagged === 0);
t("every problem has >= 2 structured citations", loaded.problems.every(({ problem: p }) => p.initial_references.length >= 2 && p.initial_references.some((r) => r.id_type !== "URL")));
t("every citation passes the contract validator", loaded.problems.every(({ problem: p }) => p.initial_references.every((r, i) => validateCitation({ id_type: r.id_type, identifier: r.identifier, title: r.title }, `r${i}`).ok)));
t("every problem status is OPEN", loaded.problems.every(({ problem: p }) => p.status === "OPEN"));
t("taxonomy.json matches lib/contracts", loaded.taxonomy.disciplines.length === DISCIPLINES.length && loaded.taxonomy.collections.length === COLLECTIONS.length);
t("MANIFEST counts match", loaded.manifest.problem_count === loaded.problems.length);

// ---- negative cases (benign placeholders only)
t("duplicate slug rejected", !mutated((ps) => { ps[1].slug = ps[0].slug; }).ok);
t("duplicate id rejected", !mutated((ps) => { ps[1].id = ps[0].id; }).ok);
t("unknown primary discipline rejected", !mutated((ps) => { ps[0].primary_discipline = "no-such-discipline"; }).ok);
t("unknown secondary discipline rejected", !mutated((ps) => { ps[0].secondary_disciplines = ["no-such-discipline"]; }).ok);
t("unknown collection rejected", !mutated((ps) => { ps[0].collections = ["no-such-collection"]; }).ok);
t("empty required field rejected", !mutated((ps) => { ps[0].why_it_matters = ""; }).ok);
t("bad DOI rejected", !mutated((ps) => { ps[0].initial_references[0].identifier = "not-a-doi"; }).ok);
t("bad PMID rejected", !mutated((ps) => { ps[0].initial_references[0].id_type = "PMID"; ps[0].initial_references[0].identifier = "abc"; }).ok);
t("single citation rejected", !mutated((ps) => { ps[0].initial_references = ps[0].initial_references.slice(0, 1); }).ok);
t("citekey/library disagreement rejected", !mutated((ps) => { ps[0].initial_references[0].identifier = "10.1000/placeholder.invalid"; }).ok);
t("unknown citekey rejected", !mutated((ps) => { ps[0].initial_references[0].citekey = "nosuchkey"; }).ok);
t("extra property rejected by schema", !mutated((ps) => { (ps[0] as unknown as Record<string, unknown>).surprise = 1; }).ok);
t("bad id format rejected", !mutated((ps) => { ps[0].id = "X-1"; }).ok);
t("too few problems rejected", !validateCatalogue({ ...clone(loaded), problems: loaded.problems.slice(0, 50) }, { checkManifest: false }).ok);
t("uncovered top-level discipline rejected", !validateCatalogue({ ...clone(loaded), problems: loaded.problems.filter(({ problem: p }) => p.primary_discipline !== "ecology" && !p.secondary_disciplines.includes("ecology")) }, { checkManifest: false }).ok);
t("atherosclerosis shortfall rejected", !mutated((ps) => { ps.forEach((p) => { p.collections = p.collections.filter((c) => c !== "atherosclerosis"); }); }).ok);
// the safety pre-screen is wired in: a text that the contract rules BLOCK (an e-mail-shaped placeholder) must fail validation
t("pre-screen wired (placeholder PII marker blocked)", !mutated((ps) => { ps[0].why_it_matters += " contact prohibited_protocol_marker@example.com for details of this entry"; }).ok);
t("schema validator: type mismatch detected", validateAgainstSchema({ id: 5 }, loaded.schema).length > 0);

// ---- seed mapping + idempotency (in-memory fake of ltsb_import_problems semantics)
const items = buildSeedItems(loaded);
t("seed items == problems", items.length === loaded.problems.length);
t("seed mapping deterministic", JSON.stringify(items) === JSON.stringify(buildSeedItems(loadCatalogue())));
t("summary within 600 chars", items.every((i) => i.summary.length <= 600));
t("statement within 20000 chars", items.every((i) => i.statement_markdown.length <= 20000 && i.statement_markdown.length > 100));
t("statement keeps established/open separation", items.every((i) => i.statement_markdown.includes("## What is established") && i.statement_markdown.includes("## What remains open")));
t("seed carries primary + collections", items.every((i, k) => i.discipline_slug === loaded.problems[k].problem.primary_discipline && i.collection_slugs.length === loaded.problems[k].problem.collections.length));
t("toSeedItem stable id", toSeedItem(loaded.problems[0].problem).id === loaded.problems[0].problem.id);

const store = new Map<string, unknown>();
let calls = 0;
const fakeRpc = async (batch: typeof items) => {
  calls++;
  let inserted = 0, updated = 0;
  for (const it of batch) { if (store.has(it.id)) updated++; else inserted++; store.set(it.id, it); }
  return { inserted, updated, total: batch.length };
};
const r1 = await seedItems(items, fakeRpc);
const r2 = await seedItems(items, fakeRpc);
t("first seed inserts all", r1.inserted === items.length && r1.updated === 0, JSON.stringify(r1));
t("second seed inserts none (idempotent)", r2.inserted === 0 && r2.updated === items.length, JSON.stringify(r2));
t("store has no duplicates", store.size === items.length);
t("batched", calls === 2 * Math.ceil(items.length / 12));

console.log(`A04 catalogue.smoke: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
