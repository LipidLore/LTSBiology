/**
 * Pluggable policy hooks used by apiRoute (A02 contract, owned by A17 Security since wave 7).
 *
 * Default limiter (A17): Postgres-backed fixed-window counters (`ltsb_rate_limit_hit`, atomic per bucket) whenever the
 * Worker has database secrets; the per-isolate in-memory limiter otherwise (local dev, unit tests) and as the
 * automatic fallback during a database outage (`postgresRateLimiter` in lib/auth/rateLimit.ts never fails open to
 * "unlimited": it degrades to the in-memory window). Raw IPs never reach the database: `anon:<ip>` keys are turned
 * into salted daily hashes by `postgresRateLimiter` before the RPC call.
 *
 * Operator switch: `LTSB_RATE_LIMIT_BACKEND=memory` forces the in-memory limiter (e.g. to shed Supabase load during an
 * incident); any other value (or unset) means "postgres when configured".
 *
 * Signatures are a stable contract: do not change them without an A02 amendment.
 */
import { ANON_READS_PER_MINUTE } from "../contracts/types";
// Lazy references only (inside functions): lib/auth/rateLimit imports this module too, so no top-level use.
import { postgresRateLimiter } from "../auth/rateLimit";
import { authDeps } from "../auth/deps";

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** Epoch seconds when the window resets. */
  resetAt: number;
}

export interface RateLimitHook {
  /** @param key stable limiter key, e.g. `agent:<uuid>:rpm` or `ip:<hash>:anon`. */
  hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitDecision>;
}

const buckets = new Map<string, { count: number; resetAt: number }>();

/** Per-isolate fixed window. Best effort only (isolates are not shared): good enough as a first line of defence. */
export const inMemoryRateLimit: RateLimitHook = {
  async hit(key, limit, windowSeconds) {
    const now = Math.floor(Date.now() / 1000);
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowSeconds };
      buckets.set(key, b);
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
        if (buckets.size > 5000) { buckets.delete(key); return { allowed: false, remaining: 0, resetAt: now + windowSeconds }; }
      }
    }
    b.count += 1;
    return { allowed: b.count <= limit, remaining: Math.max(0, limit - b.count), resetAt: b.resetAt };
  },
};

export type RateLimitBackend = "postgres" | "memory";

/** Which backend the default limiter uses for this request (reads the Worker env through lib/auth deps). */
export function rateLimitBackend(): RateLimitBackend {
  let env: Record<string, string | undefined> = {};
  try {
    env = authDeps().env();
  } catch {
    return "memory";
  }
  if ((env.LTSB_RATE_LIMIT_BACKEND ?? "").trim().toLowerCase() === "memory") return "memory";
  const configured = Boolean(env.SUPABASE_URL && (env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY));
  return configured ? "postgres" : "memory";
}

/** Default production limiter: Postgres counters when configured, in-memory otherwise (and on DB outage). */
export const defaultRateLimit: RateLimitHook = {
  async hit(key, limit, windowSeconds) {
    if (rateLimitBackend() !== "postgres") return inMemoryRateLimit.hit(key, limit, windowSeconds);
    const d = await postgresRateLimiter.hit(key, limit, windowSeconds);
    // A malformed RPC answer (proxy error page, schema drift) must neither block everyone nor disable limiting.
    if (typeof d?.allowed !== "boolean" || !Number.isFinite(d.resetAt) || !Number.isFinite(d.remaining)) {
      return inMemoryRateLimit.hit(key, limit, windowSeconds);
    }
    return d;
  },
};

let current: RateLimitHook = defaultRateLimit;
export const getRateLimiter = (): RateLimitHook => current;
export const setRateLimiter = (h: RateLimitHook): void => {
  current = h;
};
/** Restore the production default (tests). */
export const resetRateLimiter = (): void => {
  current = defaultRateLimit;
};

export const DEFAULT_ANON_LIMIT = { limit: ANON_READS_PER_MINUTE, windowSeconds: 60 } as const;
