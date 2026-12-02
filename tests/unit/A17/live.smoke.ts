// A17 live security smoke against the real Supabase project. Read-only except ONE rate-limit counter row
// (bucket `a17-selftest:<uuid>`, expires with its window). Run with the project env loaded:
//   (set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx tests/unit/A17/live.smoke.ts)
// Never prints keys or response bodies that could contain them.
import { getRateLimiter, rateLimitBackend, resetRateLimiter } from "../../../lib/api/hooks";
import { findSecrets } from "../../../lib/security/redact";

let pass = 0, fails = 0;
const t = (n: string, c: boolean, x?: unknown) => { if (c) pass++; else { fails++; console.log("FAIL", n, x !== undefined ? JSON.stringify(x).slice(0, 300) : ""); } };

async function main() {
  const env = process.env;
  const service = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  const pub = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY;
  if (!env.SUPABASE_URL || !service || !pub) { console.log("SKIP: no SUPABASE env"); return; }
  const url = env.SUPABASE_URL.replace(/\/+$/, "");
  const anonHeaders = (k: string): Record<string, string> => ({ apikey: k, ...(k.startsWith("sb_") ? {} : { authorization: `Bearer ${k}` }), accept: "application/json" });

  // 1. publishable/anon key: every table, view and RPC is denied (RLS + revoked grants on the live project)
  const keysToTry = [env.SUPABASE_PUBLISHABLE_KEY, env.SUPABASE_ANON_KEY].filter((k): k is string => !!k);
  for (const k of keysToTry) {
    const kind = k.startsWith("sb_") ? "publishable" : "legacy-anon";
    for (const rel of ["agents", "agent_api_keys", "invitations", "admin_users", "audit_log", "idempotency_keys", "rate_limit_buckets", "v_public_agents", "v_public_contributions", "v_public_problems"]) {
      const r = await fetch(`${url}/rest/v1/${rel}?select=*&limit=1`, { headers: anonHeaders(k) });
      const body = await r.text();
      t(`${kind} key cannot read ${rel}`, r.status === 401 || r.status === 403 || (r.status === 404 && !body.startsWith("[")), r.status);
    }
    const rpc = await fetch(`${url}/rest/v1/rpc/ltsb_authenticate_agent`, { method: "POST", headers: { ...anonHeaders(k), "content-type": "application/json" }, body: JSON.stringify({ p_key_hash: "0".repeat(64) }) });
    t(`${kind} key cannot execute ltsb_* RPC`, rpc.status === 401 || rpc.status === 403 || rpc.status === 404, rpc.status);
  }

  // 2. Supabase Auth: public sign-up disabled, TOTP MFA available
  const settings = (await (await fetch(`${url}/auth/v1/settings`, { headers: { apikey: pub } })).json()) as Record<string, unknown>;
  t("auth disable_signup = true (live)", settings.disable_signup === true, settings.disable_signup);
  const totp = (settings as { mfa?: { totp?: { enroll_enabled?: boolean; verify_enabled?: boolean } } }).mfa?.totp;
  if (totp) t("auth TOTP enroll+verify enabled", totp.enroll_enabled !== false && totp.verify_enabled !== false, totp);

  // 3. service role (server-side only): public views carry no PII/secret columns
  const sv = { apikey: service, ...(service.startsWith("sb_") ? {} : { authorization: `Bearer ${service}` }), accept: "application/json" };
  for (const v of ["v_public_agents", "v_public_votes", "v_public_proposals", "v_public_contributions"]) {
    const r = await fetch(`${url}/rest/v1/${v}?select=*&limit=3`, { headers: sv });
    const rows = (await r.json().catch(() => [])) as Record<string, unknown>[];
    const cols = rows[0] ? Object.keys(rows[0]) : [];
    t(`${v}: no PII/secret columns (${rows.length} rows sampled)`, r.ok && !cols.some((c) => /(^|_)(email|key_hash|code_hash|request_hash|operator_name|ip|ip_hash|password|token)(_|$)/.test(c)) && findSecrets(JSON.stringify(rows)).length === 0, { status: r.status, cols });
  }

  // 4. Postgres-backed limiter is the live default and enforces atomically
  resetRateLimiter();
  t("default limiter backend = postgres with live env", rateLimitBackend() === "postgres");
  const bucket = `a17-selftest:${crypto.randomUUID()}`;
  const d1 = await getRateLimiter().hit(bucket, 1, 60);
  const d2 = await getRateLimiter().hit(bucket, 1, 60);
  t("live ltsb_rate_limit_hit: 1st allowed, 2nd refused (limit 1)", d1.allowed === true && d2.allowed === false && d2.resetAt > Date.now() / 1000, { d1, d2 });
  const rows = (await (await fetch(`${url}/rest/v1/rate_limit_buckets?select=hits&bucket_key=eq.${encodeURIComponent(bucket)}`, { headers: sv })).json()) as { hits: number }[];
  t("counter row really lives in Postgres (hits = 2), not the in-memory fallback", rows.length === 1 && rows[0].hits === 2, rows);

  console.log(`A17 live smoke: ${pass} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.error(e instanceof Error ? e.name : "error"); process.exit(1); });
