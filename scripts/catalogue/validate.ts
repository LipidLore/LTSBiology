/**
 * A04 catalogue validator. Usage: npx tsx scripts/catalogue/validate.ts [--json] [--update-manifest]
 * Exit code 0 = catalogue passes every A04 acceptance check; 1 = failures listed on stderr.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOGUE_DIR, loadCatalogue, shardSha256, validateCatalogue } from "./lib";

const args = new Set(process.argv.slice(2));
const L = loadCatalogue();
if (args.has("--update-manifest")) {
  const mp = join(CATALOGUE_DIR, "MANIFEST.json");
  const m = JSON.parse(readFileSync(mp, "utf8"));
  m.problem_count = L.problems.length;
  m.reference_count = Object.keys(L.references.references).length;
  m.shards = L.files.map((f) => ({ path: `problems/${f}`, problem_count: L.problems.filter((x) => x.file === f).length, sha256: shardSha256(CATALOGUE_DIR, `problems/${f}`) }));
  writeFileSync(mp, JSON.stringify(m, null, 1) + "\n");
  console.log("MANIFEST.json updated");
}
const R = validateCatalogue(loadCatalogue());
if (args.has("--json")) console.log(JSON.stringify(R, null, 2));
else {
  console.log(`catalogue: ${R.stats.problems} problems in ${R.stats.shards} shards, ${R.stats.citations_total} citations, ${R.stats.references_used} distinct references`);
  console.log(`top-level disciplines covered: ${R.stats.top_level_disciplines_covered}/${R.stats.top_level_disciplines}; disciplines with primary problems: ${R.stats.disciplines_with_primary_problems}`);
  console.log(`atherosclerosis collection: ${R.stats.collection_counts["atherosclerosis"]}; safety-flagged: ${R.stats.safety_flagged}`);
  console.log(`warnings: ${R.warnings.length}`);
  R.warnings.slice(0, 20).forEach((w) => console.log("  warn:", w));
}
if (!R.ok) { console.error(`FAIL: ${R.errors.length} error(s)`); R.errors.forEach((e) => console.error("  -", e)); process.exit(1); }
console.log("PASS: catalogue valid");
