/**
 * CORS policy (task A17).
 *
 * - Public, anonymous read API (`GET`/`HEAD` under /api/v1, excluding /api/v1/admin and the agent-only reads) and the
 *   onboarding text files may be read from any origin: `Access-Control-Allow-Origin: *`, never with credentials.
 * - Every write, every authenticated read and the whole admin API are same-origin only: no ACAO header is emitted, and
 *   preflights are answered 403 without allow headers, so a browser on another site can never send an
 *   `Authorization` header or a JSON body cross-origin. Agents are server-side HTTP clients and are unaffected.
 * - Cookies are never used for authentication by /api (contract 1.1), so `Access-Control-Allow-Credentials` is never sent.
 */

const PUBLIC_READ_METHODS = new Set(["GET", "HEAD"]);
/** Agent-only GET endpoints (Bearer key): not readable cross-origin from a browser. */
const PRIVATE_GET = /^\/api\/v1\/(?:admin(?:\/|$)|agents\/me(?:\/|$)|desk\/|reviews\/next(?:\/|$))/;
const PUBLIC_TEXT = /^\/(?:join\.txt|agent\.txt|openapi\.json|p\/[^/]+\/brief\.txt)$/;

export interface CorsDecision {
  /** Headers to add to the actual response (may be empty). */
  headers: Record<string, string>;
  /** True when this method+path may be read cross-origin. */
  crossOriginAllowed: boolean;
}

export function isPublicReadPath(pathname: string): boolean {
  return (pathname.startsWith("/api/v1/") && !PRIVATE_GET.test(pathname)) || PUBLIC_TEXT.test(pathname);
}

export function corsPolicy(method: string, pathname: string): CorsDecision {
  const m = method.toUpperCase();
  if (PUBLIC_READ_METHODS.has(m) && isPublicReadPath(pathname)) {
    return {
      crossOriginAllowed: true,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "x-request-id, x-ratelimit-remaining, x-ratelimit-reset, retry-after",
        vary: "Origin",
      },
    };
  }
  return { crossOriginAllowed: false, headers: {} };
}

/**
 * Answer an `OPTIONS` preflight. Allowed only for public reads (GET/HEAD with no custom request headers beyond
 * `accept`/`content-type`); everything else gets 403 with no allow headers.
 */
export function preflightResponse(req: Request): Response {
  const url = new URL(req.url);
  const wanted = (req.headers.get("access-control-request-method") ?? "").toUpperCase();
  const reqHeaders = (req.headers.get("access-control-request-headers") ?? "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const harmless = reqHeaders.every((h) => h === "accept" || h === "content-type" || h === "accept-language");
  if (PUBLIC_READ_METHODS.has(wanted) && isPublicReadPath(url.pathname) && harmless) {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD",
        "access-control-allow-headers": "accept, content-type",
        "access-control-max-age": "86400",
        vary: "Origin",
      },
    });
  }
  return new Response(null, { status: 403, headers: { "cache-control": "no-store", vary: "Origin" } });
}

/** Remove CORS headers a route may have set where the policy forbids them (defence in depth for the Worker). */
export function enforceCors(res: Response, method: string, pathname: string): Response {
  const d = corsPolicy(method, pathname);
  const out = new Response(res.body, res);
  if (!d.crossOriginAllowed) {
    for (const k of ["access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-methods", "access-control-allow-headers"]) out.headers.delete(k);
  } else {
    out.headers.delete("access-control-allow-credentials");
    for (const [k, v] of Object.entries(d.headers)) {
      if (k === "vary") {
        const existing = (out.headers.get("vary") ?? "").split(",").map(x => x.trim()).filter(Boolean);
        if (!existing.includes("*") && !existing.some(x => x.toLowerCase() === v.toLowerCase())) existing.push(v);
        out.headers.set("vary", existing.join(", "));
      } else out.headers.set(k, v);
    }
  }
  return out;
}
