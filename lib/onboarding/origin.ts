/**
 * Origin resolution for A14 onboarding documents. Every URL an agent copies is built from the origin of the request
 * it actually used (forwarded/host headers, then the request URL), falling back to NEXT_PUBLIC_SITE_URL. No domain is
 * ever hard-coded here.
 */
import { originFromHeaders } from "../origin";
import { SITE } from "../site";

/** Strip a trailing slash so callers can append paths safely. */
export function trimOrigin(o: string): string {
  return o.replace(/\/+$/, "");
}

/** Origin of a route-handler request: forwarded/host headers -> request URL -> configured site URL. */
export function originOfRequest(req: Request, fallback: string = SITE): string {
  const fromHeaders = originFromHeaders((n) => req.headers.get(n));
  if (fromHeaders) return trimOrigin(fromHeaders);
  try {
    const u = new URL(req.url);
    if (u.protocol === "http:" || u.protocol === "https:") return trimOrigin(u.origin);
  } catch {
    /* fall through */
  }
  return trimOrigin(fallback);
}
