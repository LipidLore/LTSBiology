/**
 * Pluggable policy hooks used by apiRoute. A02 ships safe in-memory defaults so every route is protected from
 * day one; task A17 (Security) takes ownership of this file and replaces the defaults with Postgres-backed
 * counters (`ltsb_rate_limit_hit`). Signatures are a stable contract: do not change them without an A02 amendment.
 */
import { ANON_READS_PER_MINUTE } from "../contracts/types";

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
      if (buckets.size > 5000) for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    }
    b.count += 1;
    return { allowed: b.count <= limit, remaining: Math.max(0, limit - b.count), resetAt: b.resetAt };
  },
};

let current: RateLimitHook = inMemoryRateLimit;
export const getRateLimiter = (): RateLimitHook => current;
export const setRateLimiter = (h: RateLimitHook): void => {
  current = h;
};

export const DEFAULT_ANON_LIMIT = { limit: ANON_READS_PER_MINUTE, windowSeconds: 60 } as const;
