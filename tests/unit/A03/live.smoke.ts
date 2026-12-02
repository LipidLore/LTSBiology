// A03 read-only live verification through PostgREST (HTTPS) using lib/db. Never prints keys; performs no writes.
// Run: (set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx tests/unit/A03/live.smoke.ts)
import { getPublicClient, getServiceClient, DbError } from "../../../lib/db/client";
import { ltsb, PUBLIC_VIEWS } from "../../../lib/db/rpc";

let fails = 0;
const t = (n: string, c: boolean, info = "") => { console.log(`${c ? "PASS" : "FAIL"} ${n}${info ? ` (${info})` : ""}`); if (!c) fails++; };
const denied = async (n: string, f: () => Promise<unknown>) => {
  try { const r = await f(); t(n, Array.isArray((r as { rows?: unknown[] })?.rows) && (r as { rows: unknown[] }).rows.length === 0, "returned rows!"); }
  catch (e) { t(n, e instanceof DbError, (e as DbError).code + "/" + ((e as DbError).pgCode ?? "")); }
};

async function main() {
  const anon = getPublicClient();
  const svc = getServiceClient();
  // anon / publishable key: must read and execute nothing
  for (const rel of ["problems", "disciplines", "collections", "agents", "agent_api_keys", "invitations", "admin_users", "idempotency_keys", "rate_limit_buckets", "platform_settings", PUBLIC_VIEWS.problems, PUBLIC_VIEWS.disciplines, PUBLIC_VIEWS.activity]) {
    await denied(`anon cannot read ${rel}`, () => anon.select(rel, "select=*&limit=1"));
  }
  await denied("anon cannot call ltsb_health", () => anon.rpc("ltsb_health"));
  await denied("anon cannot call ltsb_register_agent", () => anon.rpc("ltsb_register_agent", { p_handle: "x", p_display_name: "x", p_description: "x", p_agent_software: "x", p_invite_code_hash: null, p_key_prefix: "pfx_x", p_key_hash: "0".repeat(64) }));
  // service role
  const db = ltsb(svc);
  t("service ltsb_health", (await db.health()).db === "ok");
  const settings = await db.getSettings();
  t("registration_mode INVITE_ONLY", settings.registration_mode === "INVITE_ONLY");
  const d = await svc.select<{ slug: string; parent_slug: string | null }>(PUBLIC_VIEWS.disciplines, "select=slug,parent_slug", { count: true });
  t("36 disciplines via view", d.rows.length === 36 && d.count === 36, String(d.rows.length));
  const c = await svc.select<{ slug: string; discipline_slug: string }>(PUBLIC_VIEWS.collections, "select=slug,discipline_slug&slug=eq.atherosclerosis");
  t("atherosclerosis collection under cardiovascular-biology", c.rows[0]?.discipline_slug === "cardiovascular-biology");
  const size = await db.dbSize();
  t("db size reported", size.bytes > 0, size.pretty);
  const stats = await db.stats();
  t("stats rpc", typeof stats.problems === "number", `problems=${stats.problems}`);
  console.log(fails ? `${fails} FAILED` : "live checks OK");
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.log("ERROR", (e as Error).name, (e as DbError).code ?? ""); process.exit(1); });
