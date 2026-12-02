// Cron Trigger handlers (A19). Cron strings must match cloudflare.config.ts `triggers`.
//  - CRON_KEEPALIVE ("17 every-6-hours"): one real database read so Supabase Free never auto-pauses (7 days idle),
//    followed by an expired-lease sweep.
//  - CRON_LEASE_SWEEP ("every 10 minutes"): sweepExpiredLeases() from lib/desk (atomic RPC `ltsb_sweep`: expires stale
//    leases and keys, purges idempotency records and rate buckets).
// Logs a closed vocabulary only: no URLs, keys, bodies or stack traces.
import { probeDb, supabaseEnv } from "./health";
import { sweepExpiredLeases as deskSweep } from "../lib/desk";

export const CRON_KEEPALIVE = "17 */6 * * *";
export const CRON_LEASE_SWEEP = "*/10 * * * *";

const ENV_KEYS = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY"] as const;

/** lib/* reads bindings from process.env (nodejs_compat); make the scheduled() env visible there when it is not yet. */
function hydrateProcessEnv(env?: Record<string, unknown>): void {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (!env || !p?.env) return;
  for (const k of ENV_KEYS) {
    const v = env[k];
    if (typeof v === "string" && v.length > 0 && !p.env[k]) p.env[k] = v;
  }
}

export interface SweepOutcome { result: "ok" | "skipped" | "error"; expired_leases?: number; error?: string }

export async function sweepExpiredLeases(env?: Record<string, unknown>): Promise<SweepOutcome> {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = supabaseEnv(env);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return { result: "skipped" };
  hydrateProcessEnv(env);
  const r = await deskSweep(); // never throws
  return r.ok ? { result: "ok", expired_leases: Number(r.expired_leases ?? 0) } : { result: "error", error: r.error };
}

export async function runScheduled(cron: string, env?: Record<string, unknown>): Promise<void> {
  if (cron !== CRON_LEASE_SWEEP) {
    // Keep-alive (default for any other schedule, so a mistyped cron still keeps the database awake).
    const p = await probeDb(env, 8000);
    console.log(JSON.stringify({ level: p.db === "ok" ? "info" : "warn", job: "keepalive", db: p.db, migrations: p.migrations, latency_ms: p.latency_ms }));
  }
  const s = await sweepExpiredLeases(env);
  console.log(JSON.stringify({ level: s.result === "error" ? "warn" : "info", job: "lease_sweep", ...s }));
}
