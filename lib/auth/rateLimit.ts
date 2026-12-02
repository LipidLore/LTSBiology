/**
 * Rate-limit helpers (task A05) backed by the Postgres counter RPC `ltsb_rate_limit_hit`.
 * - `agentRateLimit` plugs into `apiRoute({ rateLimit })` (key + limits; the hook in lib/api/hooks.ts counts).
 * - `postgresRateLimiter` is a RateLimitHook A17 can install with `setRateLimiter` (falls back to in-memory on DB outage).
 * - `enforceRateLimit` performs one DB-backed check inline (e.g. registration 5/hour per salted IP hash).
 * Raw IPs are never stored: buckets use `hashIp` (SHA-256 of salt + UTC day + IP).
 */
import { ApiError } from "../api/errors";
import { inMemoryRateLimit, type RateLimitDecision, type RateLimitHook } from "../api/hooks";
import { DEFAULT_AGENT_RATE_LIMITS, REGISTRATIONS_PER_HOUR_PER_IP } from "../contracts/types";
import { sha256Hex } from "../db/client";
import type { AuthenticatedAgent } from "./agent";
import { authDeps } from "./deps";

export const KEY_ROTATIONS_PER_HOUR = 10;

export function agentRateLimit(auth: AuthenticatedAgent): { key: string; limit: number; windowSeconds: number } {
  return { key: `agent:${auth.agentId}:rpm`, limit: DEFAULT_AGENT_RATE_LIMITS.requests_per_minute, windowSeconds: 60 };
}

export function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? "unknown";
}

/** Salted, daily-rotating IP hash. Salt: LTSB_IP_SALT (or OMA_IP_SALT); falls back to a digest of the server secret. */
export async function hashIp(ip: string): Promise<string> {
  const env = authDeps().env();
  const salt = env.LTSB_IP_SALT || env.OMA_IP_SALT || `derived:${await sha256Hex(`ip-salt:${env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || "ltsbiology"}`)}`;
  const day = new Date(authDeps().now()).toISOString().slice(0, 10);
  return (await sha256Hex(`${salt}|${day}|${ip}`)).slice(0, 32);
}

export async function enforceRateLimit(bucket: string, limit: number, windowSeconds: number): Promise<RateLimitDecision> {
  const r = await authDeps().db().rateLimitHit(bucket, windowSeconds, limit);
  if (!r.allowed) throw new ApiError("RATE_LIMITED", "Rate limit exceeded.", { retryAfterSeconds: Math.max(1, r.retry_after_seconds) });
  return { allowed: true, remaining: r.remaining, resetAt: r.reset_at };
}

export async function enforceRegistrationLimit(req: Request): Promise<RateLimitDecision> {
  return enforceRateLimit(`register:ip:${await hashIp(clientIp(req))}`, REGISTRATIONS_PER_HOUR_PER_IP, 3600);
}

export const postgresRateLimiter: RateLimitHook = {
  async hit(key, limit, windowSeconds) {
    try {
      // Anonymous keys carry a raw IP (`anon:<ip>`): hash before it reaches the database.
      const bucket = key.startsWith("anon:") ? `anon:${await hashIp(key.slice(5))}` : key;
      const r = await authDeps().db().rateLimitHit(bucket, windowSeconds, limit);
      return { allowed: r.allowed, remaining: r.remaining, resetAt: r.reset_at };
    } catch {
      return inMemoryRateLimit.hit(key, limit, windowSeconds);
    }
  },
};
