/**
 * HTTP security headers (task A17). Pure functions, no I/O: the Worker entry (A19, worker/entry.ts `secure()`) calls
 * `applySecurityHeaders(res, { pathname, supabaseUrl })` on every response it returns.
 *
 * HTML documents get a CSP that only allows same-origin resources. Scripts need 'unsafe-inline' because vinext/Next
 * stream the RSC payload as inline <script> chunks without nonces; the residual XSS risk is closed at the source
 * (React escaping only, zero raw-HTML sinks — enforced by tests/unit/A17/static.audit.ts). When the renderer can
 * supply a per-request nonce, pass `nonce` and the policy switches to 'nonce-…' 'strict-dynamic' with no
 * 'unsafe-inline' for scripts.
 *
 * API / JSON / text responses get `default-src 'none'; frame-ancestors 'none'; sandbox`: nothing they return is ever
 * executed or framed.
 */

export interface CspOptions {
  /** Supabase project URL: the admin console (only) talks to Supabase Auth from the browser. */
  supabaseUrl?: string | null;
  /** Per-request nonce (base64, >= 16 bytes of entropy). */
  nonce?: string | null;
  /** Add `upgrade-insecure-requests` (default true; false for http://localhost dev). */
  upgradeInsecure?: boolean;
}

const NONCE_RE = /^[A-Za-z0-9+/_-]{16,128}={0,2}$/;

/** Only an https origin (scheme + host [+ port]) may be added to connect-src. Anything else is ignored. */
export function safeOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    if (!/^[a-z0-9.-]+$/i.test(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function buildCsp(opts: CspOptions = {}): string {
  const supabase = safeOrigin(opts.supabaseUrl);
  const nonce = opts.nonce && NONCE_RE.test(opts.nonce) ? opts.nonce : null;
  const scriptSrc = nonce ? `'self' 'nonce-${nonce}' 'strict-dynamic'` : `'self' 'unsafe-inline'`;
  const directives: [string, string][] = [
    ["default-src", "'self'"],
    ["script-src", scriptSrc],
    ["script-src-attr", "'none'"],
    ["style-src", "'self' 'unsafe-inline'"],
    ["img-src", "'self' data:"],
    ["font-src", "'self' data:"],
    ["connect-src", supabase ? `'self' ${supabase}` : "'self'"],
    ["media-src", "'none'"],
    ["object-src", "'none'"],
    ["frame-src", "'none'"],
    ["child-src", "'none'"],
    ["worker-src", "'self'"],
    ["manifest-src", "'self'"],
    ["base-uri", "'none'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
  const parts = directives.map(([k, v]) => `${k} ${v}`);
  if (opts.upgradeInsecure !== false) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

/** CSP for non-document responses (JSON, text, OpenAPI). */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox";

export const PERMISSIONS_POLICY = [
  "accelerometer=()", "autoplay=()", "browsing-topics=()", "camera=()", "display-capture=()", "encrypted-media=()",
  "fullscreen=(self)", "geolocation=()", "gyroscope=()", "hid=()", "interest-cohort=()", "magnetometer=()",
  "microphone=()", "midi=()", "payment=()", "picture-in-picture=()", "publickey-credentials-get=()", "serial=()",
  "usb=()", "xr-spatial-tracking=()",
].join(", ");

/** Two years, subdomains included. `preload` is deliberately NOT set: the project runs on *.workers.dev in v1. */
export const HSTS = "max-age=63072000; includeSubDomains";

export type ResponseKind = "document" | "api";

export interface SecurityHeaderOptions extends CspOptions {
  kind: ResponseKind;
  /** Request path: `/admin` documents also get `X-Robots-Tag: noindex` and `Cache-Control: no-store`. */
  pathname?: string;
  /** Send HSTS (default true; only meaningful over https). */
  hsts?: boolean;
}

/** The complete header set for one response kind. Keys are lower-case. */
export function securityHeaders(opts: SecurityHeaderOptions): Record<string, string> {
  const h: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": PERMISSIONS_POLICY,
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": opts.kind === "api" ? "cross-origin" : "same-origin",
    "x-dns-prefetch-control": "off",
    "x-permitted-cross-domain-policies": "none",
    "content-security-policy": opts.kind === "document" ? buildCsp(opts) : API_CSP,
  };
  if (opts.hsts !== false) h["strict-transport-security"] = HSTS;
  if (opts.pathname && isAdminPath(opts.pathname)) {
    h["x-robots-tag"] = "noindex, nofollow, noarchive";
    h["cache-control"] = "private, no-store";
  }
  return h;
}

export function isAdminPath(pathname: string): boolean {
  return /^\/(?:admin|api\/v1\/admin)(?:\/|$)/.test(pathname);
}

/** Classify a response by its Content-Type. */
export function responseKind(res: Response): ResponseKind {
  return (res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html") ? "document" : "api";
}

export interface ApplyOptions extends CspOptions {
  pathname?: string;
  hsts?: boolean;
}

/**
 * Return a response carrying the full security header set. Headers already set by the route are overwritten except
 * `cache-control` on non-admin paths. Immutable responses (e.g. from fetch/cache) are copied first.
 */
export function applySecurityHeaders(res: Response, opts: ApplyOptions = {}): Response {
  const out = new Response(res.body, res);
  const headers = securityHeaders({ ...opts, kind: responseKind(res) });
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  // JSON without a charset is shown as Latin-1 by some browsers.
  if ((out.headers.get("content-type") ?? "") === "application/json") out.headers.set("content-type", "application/json; charset=utf-8");
  out.headers.delete("x-powered-by");
  out.headers.delete("server");
  return out;
}

/** Names of the headers every response must carry (used by tests and the E2E checker). */
export const REQUIRED_SECURITY_HEADERS = [
  "content-security-policy",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
  "strict-transport-security",
] as const;

/** List the required headers that are missing or weaker than this module's policy. Empty = compliant. */
export function auditSecurityHeaders(h: Headers): string[] {
  const problems: string[] = [];
  for (const k of REQUIRED_SECURITY_HEADERS) if (!h.get(k)) problems.push(`missing ${k}`);
  if ((h.get("x-content-type-options") ?? "").toLowerCase() !== "nosniff") problems.push("x-content-type-options != nosniff");
  if ((h.get("x-frame-options") ?? "").toUpperCase() !== "DENY") problems.push("x-frame-options != DENY");
  const csp = h.get("content-security-policy") ?? "";
  if (!/frame-ancestors 'none'/.test(csp)) problems.push("csp lacks frame-ancestors 'none'");
  if (!/object-src 'none'|default-src 'none'/.test(csp)) problems.push("csp allows plugins (object-src)");
  if (/\*(?![.\w])|\bhttp:|'unsafe-eval'/.test(csp)) problems.push("csp contains a wildcard, http: or 'unsafe-eval'");
  const hsts = /max-age=(\d+)/.exec(h.get("strict-transport-security") ?? "");
  if (!hsts || Number(hsts[1]) < 31536000) problems.push("hsts max-age < 1 year");
  return problems;
}
