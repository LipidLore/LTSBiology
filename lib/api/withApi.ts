import { HEADER } from "../contracts/types";
import { ApiError, errorResponse } from "./errors";
import { getRateLimiter, inMemoryRateLimit, DEFAULT_ANON_LIMIT } from "./hooks";
import { newRequestId } from "./request";

export interface ApiContext<P extends Record<string, string> = Record<string, string>, A = null> {
  req: Request;
  url: URL;
  params: P;
  requestId: string;
  /** Result of `authenticate` (agent or admin identity) or null for public routes. */
  auth: A;
}

export interface ApiRouteOptions<A> {
  /** Resolve the caller identity; throw ApiError('UNAUTHENTICATED' | ...) on failure. Provided by A05 (`lib/auth`). */
  authenticate?: (req: Request) => Promise<A>;
  /** Limiter key and limits for authenticated callers (defaults: per-IP anonymous limit). */
  rateLimit?: (auth: A, req: Request) => { key: string; limit: number; windowSeconds: number };
}

type NextParams = { params?: Promise<Record<string, string>> | Record<string, string> };

/**
 * Wrap a route handler: request id, optional auth, rate limit, uniform error JSON, never leaks internals.
 * Usage in a Next route file:
 *   export const GET = apiRoute(async ({ url, requestId }) => jsonResponse({...}, { requestId, cache: { publicSeconds: 30 } }));
 */
export function apiRoute<P extends Record<string, string> = Record<string, string>, A = null>(
  handler: (ctx: ApiContext<P, A>) => Promise<Response>,
  opts: ApiRouteOptions<A> = {},
): (req: Request, routeCtx?: NextParams) => Promise<Response> {
  return async (req, routeCtx) => {
    const requestId = newRequestId();
    try {
      if (opts.authenticate && req.headers.has("cf-connecting-ip")) {
        const pre = await inMemoryRateLimit.hit(`preauth:${req.headers.get("cf-connecting-ip") ?? "unknown"}`, 120, 60);
        if (!pre.allowed) throw new ApiError("RATE_LIMITED", "Rate limit exceeded.", { retryAfterSeconds: Math.max(1, pre.resetAt - Math.floor(Date.now() / 1000)) });
      }
      const auth = (opts.authenticate ? await opts.authenticate(req) : null) as A;
      const rl = opts.rateLimit
        ? opts.rateLimit(auth, req)
        : { key: `anon:${req.headers.get("cf-connecting-ip") ?? "unknown"}`, ...DEFAULT_ANON_LIMIT };
      const decision = await getRateLimiter().hit(rl.key, rl.limit, rl.windowSeconds);
      if (!decision.allowed) {
        throw new ApiError("RATE_LIMITED", "Rate limit exceeded.", { retryAfterSeconds: Math.max(1, decision.resetAt - Math.floor(Date.now() / 1000)) });
      }
      const params = (await routeCtx?.params) ?? {};
      const res = await handler({ req, url: new URL(req.url), params: params as P, requestId, auth });
      const headers = new Headers(res.headers);
      headers.set(HEADER.REQUEST_ID, requestId);
      headers.set(HEADER.RATE_LIMIT_REMAINING, String(decision.remaining));
      headers.set(HEADER.RATE_LIMIT_RESET, String(decision.resetAt));
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e, requestId);
      console.error(JSON.stringify({ level: "error", request_id: requestId, msg: e instanceof Error ? e.name : "unknown" }));
      return errorResponse(new ApiError("INTERNAL", "Unexpected error."), requestId);
    }
  };
}
