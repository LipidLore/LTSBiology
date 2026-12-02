/**
 * A04 idempotent catalogue seeder. Usage:
 *   npx tsx scripts/catalogue/seed.ts [--dry-run] [--verify-only] [--env-file <path>]
 * Writes through the SECURITY DEFINER RPC `ltsb_import_problems` (upsert keyed on the stable problem id / slug; discipline,
 * collection and citation links are replaced with the imported set) using getServiceClient() over HTTPS (PostgREST), so it
 * works from networks where direct Postgres (5432/6543) is blocked. Re-running yields {inserted: 0, updated: N} and no duplicates.
 * Credentials: SUPABASE_URL + SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY from the environment or an env file
 * (default /workspace/.ltsbiology-secrets.env). Secrets are never printed.
 */
import { existsSync, readFileSync } from "node:fs";
import type { DbClient } from "../../lib/db/client";
import { buildSeedItems, loadCatalogue, validateCatalogue, type SeedItem } from "./lib";

export const DEFAULT_ENV_FILE = "/workspace/.ltsbiology-secrets.env";
export const BATCH_SIZE = 12;

/** Parse KEY=VALUE lines into process.env (does not override existing variables). Returns the NAMES loaded, never values. */
export function loadEnvFile(path: string): string[] {
  if (!existsSync(path)) return [];
  const loaded: string[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]] === undefined) { process.env[m[1]] = v; loaded.push(m[1]); }
  }
  return loaded;
}

export interface SeedResult { batches: number; inserted: number; updated: number; total: number }

/** Import items in batches through the RPC. `rpc` is injectable for tests. */
export async function seedItems(
  items: SeedItem[],
  rpc: (items: SeedItem[]) => Promise<{ inserted: number; updated: number; total: number }>,
  batchSize = BATCH_SIZE,
): Promise<SeedResult> {
  const out: SeedResult = { batches: 0, inserted: 0, updated: 0, total: 0 };
  for (let i = 0; i < items.length; i += batchSize) {
    const r = await rpc(items.slice(i, i + batchSize));
    out.batches++; out.inserted += r.inserted; out.updated += r.updated; out.total += r.total;
  }
  return out;
}

export interface LiveCounts { problems: number; problem_collections_atherosclerosis: number; citations: number; collections: Record<string, number>; disciplines_with_problems: number }

export async function liveCounts(db: DbClient): Promise<LiveCounts> {
  const problems = await db.select("problems", "select=id&limit=1", { count: true });
  const cits = await db.select("citations", "select=id&problem_id=not.is.null&limit=1", { count: true });
  const colls = await db.select<{ slug: string; problem_count: number }>("v_collections", "select=slug,problem_count");
  const discs = await db.select<{ slug: string; problem_count: number }>("v_disciplines", "select=slug,problem_count&problem_count=gt.0");
  const collections = Object.fromEntries(colls.rows.map((c) => [c.slug, c.problem_count]));
  return { problems: problems.count ?? -1, problem_collections_atherosclerosis: collections["atherosclerosis"] ?? 0, citations: cits.count ?? -1, collections, disciplines_with_problems: discs.rows.length };
}

async function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes("--dry-run");
  const verifyOnly = argv.includes("--verify-only");
  const ef = argv.indexOf("--env-file");
  const L = loadCatalogue();
  const R = validateCatalogue(L);
  if (!R.ok) { console.error("Refusing to seed: catalogue validation failed"); R.errors.forEach((e) => console.error("  -", e)); process.exit(1); }
  const items = buildSeedItems(L);
  console.log(`validated ${items.length} problems (${items.reduce((n, i) => n + i.seed_citations.length, 0)} citations)`);
  if (dry) { console.log("dry-run: nothing written"); return; }

  const names = loadEnvFile(ef >= 0 ? argv[ef + 1] : DEFAULT_ENV_FILE);
  if (names.length) console.log(`loaded ${names.length} variable(s) from env file (values not shown)`);
  const { getServiceClient } = await import("../../lib/db/client");
  const { ltsb } = await import("../../lib/db/rpc");
  const db = getServiceClient(undefined, { timeoutMs: 120000 });
  const api = ltsb(db);
  const before = await liveCounts(db);
  console.log("before:", JSON.stringify({ problems: before.problems, atherosclerosis: before.problem_collections_atherosclerosis }));
  if (!verifyOnly) {
    const r = await seedItems(items, (batch) => api.importProblems("SYSTEM", null, batch as never));
    console.log(`seed: batches=${r.batches} inserted=${r.inserted} updated=${r.updated} total=${r.total}`);
  }
  const after = await liveCounts(db);
  console.log("after:", JSON.stringify({ problems: after.problems, atherosclerosis: after.problem_collections_atherosclerosis, citations: after.citations, disciplines_with_problems: after.disciplines_with_problems }));
  if (after.problems < 100 || after.problem_collections_atherosclerosis < 15) { console.error("FAIL: live counts below thresholds"); process.exit(1); }
}

const isMain = process.argv[1] && /seed\.ts$/.test(process.argv[1]);
if (isMain) main().catch((e) => { console.error("seed failed:", e instanceof Error ? `${e.name}: ${e.message}` : "unknown error"); process.exit(1); });
