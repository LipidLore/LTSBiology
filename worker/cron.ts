// Cron Trigger handlers (A19). Cron strings must match cloudflare.config.ts `triggers`.
//  - CRON_KEEPALIVE ("17 every-6-hours"): one real database read so Supabase Free never auto-pauses (7 days idle).
//  - CRON_LEASE_SWEEP ("every 10 minutes"): calls ltsb_sweep_expired_leases (provided by A03; absent = skipped,
//    leases also expire lazily on read).
// Logs a closed vocabulary only: no URLs, keys, bodies or stack traces.
import { probeDb, supabaseEnv, supabaseHeaders } from "./health";

export const CRON_KEEPALIVE = "17 */6 * * *";
export const CRON_LEASE_SWEEP = "*/10 * * * *";

export async function sweepExpiredLeases(env?: Record<string, unknown>): Promise<"ok" | "skipped" | "error"> {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = supabaseEnv(env);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return "skipped";
  try {
    const res = await fetch(`${SUPABASE_URL.replace(/\/$/, "")}/rest/v1/rpc/ltsb_sweep_expired_leases`, {
      method: "POST",
      headers: { ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY), "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) return "ok";
    return res.status === 404 ? "skipped" : "error"; // 404: RPC not deployed yet (A03 pending)
  } catch {
    return "error";
  }
}

export async function runScheduled(cron: string, env?: Record<string, unknown>): Promise<void> {
  if (cron === CRON_LEASE_SWEEP) {
    console.log(JSON.stringify({ level: "info", job: "lease_sweep", result: await sweepExpiredLeases(env) }));
    return;
  }
  // Keep-alive (default for any other schedule, so a mistyped cron still keeps the database awake).
  const p = await probeDb(env, 8000);
  console.log(JSON.stringify({ level: p.db === "ok" ? "info" : "warn", job: "keepalive", db: p.db, migrations: p.migrations, latency_ms: p.latency_ms }));
}
