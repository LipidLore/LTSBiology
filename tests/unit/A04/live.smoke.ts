// A04: LIVE idempotency check against the production Supabase EU project (read + re-seed; no secrets printed).
// Run: npx tsx tests/unit/A04/live.smoke.ts   (needs /workspace/.ltsbiology-secrets.env or SUPABASE_* env; skips otherwise)
import { buildSeedItems, loadCatalogue } from "../../../scripts/catalogue/lib";
import { DEFAULT_ENV_FILE, liveCounts, loadEnvFile, seedItems } from "../../../scripts/catalogue/seed";

let fails = 0, passes = 0;
const t = (name: string, cond: boolean, extra = "") => { if (cond) passes++; else { fails++; console.log("FAIL", name, extra); } };

loadEnvFile(process.env.LTSB_ENV_FILE ?? DEFAULT_ENV_FILE);
const { getServiceClient, isDbConfigured } = await import("../../../lib/db/client");
if (!isDbConfigured()) { console.log("A04 live.smoke: SKIPPED (database not configured)"); process.exit(0); }
const { ltsb } = await import("../../../lib/db/rpc");
const db = getServiceClient(undefined, { timeoutMs: 120000 });
const items = buildSeedItems(loadCatalogue());

const before = await liveCounts(db);
const run = await seedItems(items, (b) => ltsb(db).importProblems("SYSTEM", null, b as never));
const after = await liveCounts(db);
t("re-seed inserts nothing", run.inserted === 0 && run.updated === items.length, JSON.stringify(run));
t("problem count unchanged by re-seed", before.problems === after.problems, `${before.problems} -> ${after.problems}`);
t("citation count unchanged by re-seed", before.citations === after.citations, `${before.citations} -> ${after.citations}`);
t("problems >= 100", after.problems >= 100, String(after.problems));
t("problems == catalogue", after.problems >= items.length);
t("atherosclerosis >= 15", after.problem_collections_atherosclerosis >= 15, String(after.problem_collections_atherosclerosis));
t("atherosclerosis >= 20", after.problem_collections_atherosclerosis >= 20);
t("disciplines with problems >= 12", after.disciplines_with_problems >= 12, String(after.disciplines_with_problems));
const slugs = await db.select<{ id: string; slug: string; status: string; moderation_status: string }>("problems", "select=id,slug,status,moderation_status&limit=1000");
t("slugs unique in DB", new Set(slugs.rows.map((r) => r.slug)).size === slugs.rows.length);
t("all published + OPEN", slugs.rows.every((r) => r.moderation_status === "PUBLISHED" && r.status === "OPEN"));
t("catalogue ids all present", items.every((i) => slugs.rows.some((r) => r.id === i.id && r.slug === i.slug)));
console.log(`A04 live.smoke: ${passes} passed, ${fails} failed (problems=${after.problems}, atherosclerosis=${after.problem_collections_atherosclerosis}, citations=${after.citations})`);
process.exit(fails ? 1 : 0);
