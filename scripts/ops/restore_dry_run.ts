// LTSBiology (A16) restore dry-run. Same validation as POST /api/v1/admin/restore?dry_run=true; read-only.
//   npx tsx scripts/ops/restore_dry_run.ts snapshot.ndjson [--offline]
// --offline skips the comparison with the live catalogue (no env needed).
import { readFileSync } from "node:fs";
import { annotateWithDb, parseSnapshot } from "../../lib/admin/export";

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("usage: restore_dry_run.ts <snapshot.ndjson> [--offline]");
  const { plan, problems } = parseSnapshot(readFileSync(file, "utf8"));
  if (!process.argv.includes("--offline")) await annotateWithDb(plan, problems);
  const valid = plan.format_ok && plan.errors.length === 0 && !plan.secrets_detected && plan.excluded_tables_present.length === 0;
  console.log(JSON.stringify({ valid, ...plan }, null, 2));
  if (!valid) process.exit(2);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
