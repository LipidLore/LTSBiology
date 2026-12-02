/**
 * Shared database liveness probe (A19). Used by GET /api/v1/health and by the keep-alive Cron Trigger.
 * Never returns, logs or throws secrets, URLs, response bodies or stack traces: only the closed vocabulary below.
 */
export type DbState = "ok" | "unconfigured" | "error";
export interface DbProbe {
  db: DbState;
  /** "pending" while the A03 migrations are not applied yet (the database answered, the table does not exist). */
  migrations: "applied" | "pending" | "unknown";
  latency_ms: number;
}

export interface SupabaseEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
}

/** Reads bindings from process.env (populated from Worker bindings by nodejs_compat) or from an explicit env object. */
export function supabaseEnv(env?: Record<string, unknown>): SupabaseEnv {
  const pick = (k: keyof SupabaseEnv): string | undefined => {
    const v = env?.[k] ?? (typeof process !== "undefined" ? process.env?.[k] : undefined);
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  return { SUPABASE_URL: pick("SUPABASE_URL"), SUPABASE_SERVICE_ROLE_KEY: pick("SUPABASE_SERVICE_ROLE_KEY") };
}

export function supabaseHeaders(key: string): Record<string, string> {
  // Legacy keys are JWTs (accepted as Bearer too); new sb_secret_* keys must be sent in apikey only.
  return key.startsWith("eyJ") ? { apikey: key, authorization: `Bearer ${key}` } : { apikey: key };
}

const HTTPS_SUPABASE = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/;

/** One cheap PostgREST read on the `platform_settings` table (service role, RLS bypassed): proves the database is awake. */
export async function probeDb(env?: Record<string, unknown>, timeoutMs = 4000): Promise<DbProbe> {
  const t0 = Date.now();
  const done = (db: DbState, migrations: DbProbe["migrations"]): DbProbe => ({ db, migrations, latency_ms: Date.now() - t0 });
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = supabaseEnv(env);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !HTTPS_SUPABASE.test(SUPABASE_URL)) return done("unconfigured", "unknown");
  try {
    const res = await fetch(`${SUPABASE_URL.replace(/\/$/, "")}/rest/v1/platform_settings?select=registration_mode&limit=1`, {
      headers: { ...supabaseHeaders(SUPABASE_SERVICE_ROLE_KEY), accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return done("ok", "applied");
    }
    // PostgREST answered but the table is missing (PGRST205 / 404): the database is up, migrations are not applied.
    let code = "";
    try { code = String(((await res.json()) as { code?: unknown }).code ?? ""); } catch { /* ignore body */ }
    if (res.status === 404 && code.startsWith("PGRST")) return done("ok", "pending");
    return done("error", "unknown");
  } catch {
    return done("error", "unknown");
  }
}
