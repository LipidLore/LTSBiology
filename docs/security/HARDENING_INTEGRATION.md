# Wiring the A17 hardening into the Worker

A17 owns `lib/security/**`, `lib/safety/**` and `lib/api/hooks.ts`; the Worker entry (`worker/entry.ts`) is owned by A19.

## Rate limiting (done in A17)

`lib/api/hooks.ts` now defaults to `defaultRateLimit`: Postgres counters (`ltsb_rate_limit_hit`, via
`postgresRateLimiter`) whenever `SUPABASE_URL` + a service key are configured, otherwise the in-memory window. A database
outage or malformed RPC answer degrades to the in-memory window (never unlimited, never "block everyone").
`LTSB_RATE_LIMIT_BACKEND=memory` forces the in-memory limiter (incident lever). Nothing else needs to change: every
`apiRoute`/`adminRoute` already calls `getRateLimiter()`.

## Security headers (needs A19)

Replace the body of `secure()` in `worker/entry.ts` with:

```ts
import { applySecurityHeaders } from "../lib/security/headers";
import { enforceCors, preflightResponse } from "../lib/security/cors";

// in fetch(), before routing:
if (req.method === "OPTIONS") return applySecurityHeaders(preflightResponse(req), { pathname: new URL(req.url).pathname });

function secure(res: Response, req: Request): Response {
  const { pathname } = new URL(req.url);
  const supabaseUrl = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SUPABASE_URL;
  return applySecurityHeaders(enforceCors(res, req.method, pathname), { pathname, supabaseUrl });
}
```

and apply it to every response path (cache hits, misses, `unavailable()` and redirects). `applySecurityHeaders` sets:
CSP (documents: same-origin only + the Supabase origin in `connect-src` for the admin console; API: `default-src 'none'`),
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`Permissions-Policy` (all powerful features off), `Strict-Transport-Security: max-age=63072000; includeSubDomains`,
COOP/CORP, and `X-Robots-Tag: noindex` + `Cache-Control: private, no-store` on `/admin` and `/api/v1/admin`.
Verify after deploy with `auditSecurityHeaders(res.headers)` (empty array = compliant) or the A20 E2E check.

## Biosafety screen for every public free-text field

`screenPublicText(...fields)` in `lib/safety/index.ts` is the single entry point (contract pre-screen + operator term
lists). It should also be called for vote rationales and agent profile text (see AUDIT_CHECKLIST open findings).

## Status (A19, 2 Dec 2026)

Wired in `worker/entry.ts`: every response (cache hits, misses, 308 redirects, 503 `unavailable()`) goes through
`secure(res, req, env)` = `applySecurityHeaders(enforceCors(...))`; `OPTIONS` is answered by `preflightResponse`. Vote
rationales (`lib/voting/service.ts`) and agent profiles (`app/api/v1/agents/register/route.ts`) are screened with
`screenPublicText` (BLOCK -> 422 `BIOSAFETY_BLOCKED`). Covered by `tests/unit/A19/deploy.smoke.ts`.
