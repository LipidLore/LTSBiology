// LTSBiology (A16) offline snapshot export. Same code path as GET /api/v1/admin/export, run server-side with the
// service-role env (never in a browser). Writes NDJSON without any secret.
//   set -a; . /workspace/.ltsbiology-secrets.env; set +a
//   npx tsx scripts/ops/snapshot_export.ts [out.ndjson]
import { writeFileSync, chmodSync } from "node:fs";
import { containsSecret, snapshotLines } from "../../lib/admin/export";

async function main() {
  const out = process.argv[2] ?? `ltsbiology-snapshot-${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson`;
  const { lines, counts } = await snapshotLines();
  const text = lines.join("\n") + "\n";
  if (containsSecret(text)) throw new Error("refusing to write: secret-looking content detected");
  writeFileSync(out, text, { mode: 0o600 });
  chmodSync(out, 0o600);
  console.log(JSON.stringify({ out, bytes: text.length, counts }));
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
