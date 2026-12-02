// A16 live smoke (read-only on data). Run with the project env loaded:
//   set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx tests/unit/A16/live.smoke.ts
// Verifies against the real Supabase project: admin read models + PostgREST keyset syntax, stats, catalogue export,
// NDJSON snapshot with zero secrets, restore dry-run, public leaderboard, Auth sign-up disabled, and that a real
// password-only (aal1) admin session is accepted by requireAdmin. Writes only: one sign-in/sign-out of the admin user.
import { requireAdmin, clearJwksCache } from "../../../lib/auth";
import { ApiError } from "../../../lib/api/errors";
import { adminStats, listAgents, listAudit, listInvitations, listProposals, moderationQueue } from "../../../lib/admin/queries";
import { annotateWithDb, catalogueItems, containsSecret, parseSnapshot, snapshotLines } from "../../../lib/admin/export";
import { getLeaderboard } from "../../../lib/admin/leaderboard";
import { validateCatalogueImport } from "../../../lib/admin/validators";

let pass = 0, fails = 0;
const t = (n: string, c: boolean, x?: unknown) => { if (c) pass++; else { fails++; console.log("FAIL", n, x !== undefined ? JSON.stringify(x).slice(0, 300) : ""); } };

async function main() {
  const env = process.env;
  if (!env.SUPABASE_URL || !(env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY)) { console.log("SKIP: no SUPABASE env"); return; }
  const url = env.SUPABASE_URL.replace(/\/+$/, "");
  const pub = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || "";

  const inv = await listInvitations(5, null);
  t("invitations list", Array.isArray(inv.items) && !JSON.stringify(inv).includes("code_hash"));
  const ag = await listAgents(5, null);
  t("agents list", Array.isArray(ag.items));
  if (ag.next_cursor) t("agents keyset page 2", Array.isArray((await listAgents(5, JSON.parse(atob(ag.next_cursor.replace(/-/g, "+").replace(/_/g, "/")))) ).items));
  const q = await moderationQueue("contributions", 5, null);
  const qp = await moderationQueue("proposals", 5, null);
  t("moderation queue", Array.isArray(q.items) && Array.isArray(qp.items));
  // keyset syntax against real PostgREST (timestamp with +00:00 quoted)
  const ks = await moderationQueue("contributions", 5, ["2026-01-01T00:00:00.000+00:00", "00000000-0000-0000-0000-000000000000"]);
  t("keyset or-filter accepted by PostgREST", Array.isArray(ks.items));
  const pr = await listProposals(5, null, "PENDING");
  t("proposals list", Array.isArray(pr.items));
  const au = await listAudit("audit", 5, null);
  const ml = await listAudit("moderation", 5, null);
  t("audit + moderation log", Array.isArray(au.items) && Array.isArray(ml.items));
  const st = await adminStats();
  t("stats", st.storage.limit_bytes === 524288000 && st.platform.problems >= 100 && typeof st.queues.contributions_flagged === "number", st);
  console.log(JSON.stringify({ problems: st.platform.problems, db: st.storage.pretty, agents: st.agents, queues: st.queues, registration_mode: st.registration_mode }));

  const cat = await catalogueItems();
  t("catalogue export >= 100 problems", cat.items.length >= 100, cat.items.length);
  const v = validateCatalogueImport({ items: cat.items });
  t("catalogue export re-importable (validator)", v.ok, v.ok ? null : v.issues.slice(0, 3));
  t("disciplines + collections exported", cat.disciplines.length >= 28 && cat.collections.some((c) => c.slug === "atherosclerosis"));

  const snap = await snapshotLines();
  const text = snap.lines.join("\n");
  t("snapshot no secrets", !containsSecret(text) && !text.includes('"key_hash"') && !text.includes('"code_hash"') && !text.includes("lipidlore"), snap.counts);
  const { plan, problems } = parseSnapshot(text);
  await annotateWithDb(plan, problems);
  t("restore dry-run valid on live snapshot", plan.format_ok && plan.errors.length === 0 && !plan.secrets_detected && plan.catalogue.existing_ids === problems.length && plan.catalogue.new_ids === 0, plan);
  console.log(JSON.stringify({ snapshot_bytes: text.length, counts: snap.counts }));

  for (const s of ["agents", "contributions", "problems"] as const) {
    const lb = await getLeaderboard(s);
    t(`leaderboard ${s} available`, lb.available, lb);
    console.log(`leaderboard ${s}: ${lb.items.length} rows`);
  }

  const settings = await (await fetch(`${url}/auth/v1/settings`, { headers: { apikey: pub } })).json();
  t("auth: public sign-up disabled", settings.disable_signup === true);

  if (env.ADMIN_INITIAL_PASSWORD && env.LTSB_ADMIN_EMAIL) {
    const res = await fetch(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: pub, "content-type": "application/json" }, body: JSON.stringify({ email: env.LTSB_ADMIN_EMAIL, password: env.ADMIN_INITIAL_PASSWORD }) });
    if (res.ok) {
      const s = await res.json();
      clearJwksCache();
      try {
        const admin = await requireAdmin(new Request("https://x/api/v1/admin/me", { headers: { authorization: `Bearer ${s.access_token}` } }));
        t("live aal1 admin token accepted (real JWKS verification)", admin.kind === "admin" && admin.role === "OWNER" && admin.aal === "aal1", admin);
      } catch (e) {
        t("live aal1 admin token accepted (real JWKS verification)", false, e instanceof ApiError ? e.code : String(e));
      }
      await fetch(`${url}/auth/v1/logout`, { method: "POST", headers: { apikey: pub, authorization: `Bearer ${s.access_token}` } });
    } else {
      console.log(`admin sign-in skipped (HTTP ${res.status}; password may have been changed)`);
    }
  }
  console.log(`A16 live smoke: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error(e instanceof Error ? `${e.name}: ${e.message}` : e); process.exit(1); });
