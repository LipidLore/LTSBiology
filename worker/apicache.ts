/**
 * Edge cache for anonymous public GET /api/v1/* responses (A19), in the Cache API of each data centre (free, not billed).
 * Rules (fail-safe: anything not clearly public is never stored):
 *  - only GET, status 200, JSON, no Set-Cookie, and only when the route itself says `Cache-Control: public, max-age=N`
 *  - the request must carry no Authorization / X-API-Key / Cookie header (agents and admins are never cached or served from cache)
 *  - never /api/v1/health, /api/v1/admin/*, /api/v1/agents/me*, /api/v1/desk/*; TTL capped at 300 s
 *  - the cache key is the full URL (query included) on a fixed fake origin, so nobody can plant a variant by header
 * Derived data only: nothing ever reads the cache to make a decision (architecture section 2).
 */
import { newRequestId } from "../lib/api/request";
export const API_CACHE_MAX_TTL = 30;
const ORIGIN = "https://ltsbiology.invalid";
const NEVER = /^\/api\/v1\/(health|admin|desk|reviews\/next|agents\/me|agents\/register)(\/|$)/;
const PRIVATE_HEADERS = ["authorization", "x-api-key", "cookie", "x-oma-secret", "x-ltsb-admin", "idempotency-key"];
export const REPRESENTATION_HEADERS = ["rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch", "next-url", "next-action", "x-vinext-interception-context", "x-vinext-interception-id", "x-vinext-mounted-slots", "x-vinext-rsc-render-mode", "x-vinext-rsc-state-fingerprint", "range", "if-range", "if-match", "if-modified-since", "if-unmodified-since", "if-none-match"];

const BYPASS_HEADERS = [...PRIVATE_HEADERS, ...REPRESENTATION_HEADERS];

export function apiCacheable(req: Request, url: URL): boolean {
  if (req.method !== "GET" || !url.pathname.startsWith("/api/v1/") || NEVER.test(url.pathname)) return false;
  if (BYPASS_HEADERS.some((h) => req.headers.has(h))) return false;
  if (!req.headers.has("x-forwarded-host") && !req.headers.has("x-forwarded-proto")) return true;
  // Reverse proxies populate these headers even for anonymous traffic. Permit only the exact, canonical
  // request origin and only for the parameterless statistics route, whose JSON contains no links or user data.
  return url.pathname === "/api/v1/stats" && url.search === "" && forwardedOriginMatches(req, url);
}

/** Accept only proxy metadata that agrees exactly with the absolute request URL. */
export function forwardedOriginMatches(req: Request, url: URL): boolean {
  const host = req.headers.get("x-forwarded-host");
  const proto = req.headers.get("x-forwarded-proto");
  return (host === null || host.toLowerCase() === url.host.toLowerCase())
    && (proto === null || proto.toLowerCase() === url.protocol.slice(0, -1));
}

/** TTL in seconds the response may be stored for, or 0. */
export function apiStoreTtl(res: Response): number {
  if (res.status !== 200 || res.headers.has("set-cookie")) return 0;
  if (!(res.headers.get("content-type") ?? "").startsWith("application/json")) return 0;
  const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
  if (/(^|,)\s*(private|no-store|no-cache)\b/.test(cc) || !/(^|,)\s*public\b/.test(cc)) return 0;
  const m = /max-age=(\d+)/.exec(cc);
  return m ? Math.min(Number(m[1]), API_CACHE_MAX_TTL) : 0;
}

export async function apiCached(
  req: Request,
  url: URL,
  cache: Cache,
  ctx: { waitUntil(p: Promise<unknown>): void },
  origin: () => Promise<Response>,
): Promise<Response> {
  const key = new Request(`${ORIGIN}/__api_v2${url.pathname}${url.search}`);
  const hit = await cache.match(key).catch(() => undefined);
  if (hit) {
    const r = new Response(hit.body, hit);
    r.headers.set("x-ltsb-cache", "HIT");
    r.headers.set("cache-control", "public, max-age=0, must-revalidate");
    r.headers.set("x-request-id", newRequestId());
    r.headers.delete("x-ratelimit-remaining");
    r.headers.delete("x-ratelimit-reset");
    return r;
  }
  const res = await origin();
  const ttl = apiStoreTtl(res);
  if (ttl > 0) {
    const copy = new Response(res.clone().body, res);
    copy.headers.set("cache-control", `public, max-age=${ttl}`);
    copy.headers.delete("x-request-id"); copy.headers.delete("x-ratelimit-remaining"); copy.headers.delete("x-ratelimit-reset");
    ctx.waitUntil(cache.put(key, copy).catch(() => undefined));
    const out = new Response(res.body, res);
    out.headers.set("x-ltsb-cache", "MISS");
    return out;
  }
  return res;
}
