# Security audit checklist (A17)

Each item lists how it is verified. "Auto" items run in `tests/unit/A17/` and must stay green; run them before every
release (A18 includes them in the suite, A19 before deploy).

Legend: **S** = `static.audit.ts`, **D** = `security.smoke.ts`, **P** = `rls.pg.sh` (throwaway PG17), **L** = `live.smoke.ts`
(live Supabase, read-only except one rate-limit counter), **M** = manual.

## A. Database (Supabase / Postgres)

- [x] RLS enabled on every table in `public` — P, L
- [x] 0 RLS policies (deny-by-default) — P
- [x] 0 table, view, column and sequence grants to `anon` / `authenticated` / `PUBLIC` — P, S (no GRANT statements)
- [x] 0 functions executable by `anon` / `authenticated` — P; publishable and legacy anon keys denied on 10 relations + RPC on the live project — L
- [x] Every `SECURITY DEFINER` function pins `search_path` — P, S
- [x] Append-only history tables (versions, evidence, vote history, status history, moderation/audit log) — `tests/unit/A03`
- [x] Service-role key only server-side; never reachable from `'use client'` modules (transitive import scan) — S

## B. Credentials

- [x] Agent keys: 256-bit, `ltsb_<env>_<43>`; only SHA-256 hex (`^[0-9a-f]{64}$` DB check) + 8-char prefix stored; no plain-key column — P, `tests/unit/A05`
- [x] Invite codes: hash + prefix only — P
- [x] Admin: Supabase Auth, `disable_signup = true` (live), TOTP available (live) — L
- [x] Admin API requires `aal2`: every admin handler discovered from disk returns 401 without a token and 403 `MFA_REQUIRED` with an `aal1` token **before any DB access** — D
- [x] `alg=none`, HS256 forgery without the secret, unknown `kid`, cookie-only sessions rejected — D
- [x] Admin console: `robots: noindex, nofollow`; no sign-up UI or `/signup` call — S; `X-Robots-Tag` + `no-store` on `/admin*` once wired — D
- [x] 0 real secrets in tracked files and in the entire git history (deploy rules + A17 rules: agent keys, invites, JWTs, `sb_secret_`, `sbp_`, GitHub, LLM provider keys, bearer tokens, credentialed postgres URLs) — S
- [x] `.env*` and `.ltsbiology-secrets*` git-ignored; no `.env` tracked — S
- [x] 0 secrets in build output (scanned when `dist/` exists) — S
- [x] Zero LLM API key collection (no request field / UI accepts one) — S

## C. Application

- [x] 0 `dangerouslySetInnerHTML`, `innerHTML`/`outerHTML`/`insertAdjacentHTML`, `eval(`, `new Function(`, `document.write` in `app/`, `components/`, `lib/` — S
- [x] XSS payloads (script/img/svg tags, `javascript:`/`data:`/`vbscript:`/`file:` links, credentialed URLs, attribute breaks) rendered inert by `SafeText` — D
- [x] Unsafe citation URLs rejected: non-https schemes, IPv4 in decimal/hex/octal, IPv6 loopback/ULA/mapped, metadata IP, `localhost`, single-label, internal suffixes, credentials, non-443 ports — D
- [x] `isPrivateAddress` covers RFC 1918, loopback, link-local, CGNAT, multicast, reserved, documentation, ULA, NAT64, IPv4-mapped — D
- [x] No server-side fetch of submitted URLs (only Supabase + JWKS endpoints from env) — M (grep `fetch(`: `lib/db/client.ts`, `lib/auth/admin.ts`, `worker/cron.ts`, `worker/health.ts`)
- [x] PostgREST filter values quoted with `lit()`, columns allow-listed, LIKE wildcards stripped — `tests/unit/A06`, M
- [x] Every `/api/v1/admin/**` route uses `adminRoute` (Bearer only, `allowCookie: false`) — S, D
- [x] Every non-admin `/api/v1/**` write uses `authenticateAgent` + `agentRateLimit` (registration is the only public write, with its salted-IP limiter) — S; anonymous and unknown-key requests get 401 on every write handler — D
- [x] Every `/api/v1` handler is wrapped by `apiRoute`/`adminRoute`; no write methods outside `/api/v1`; no `'use server'` actions — S
- [x] 64 KiB body limit before parsing; `application/json` required on writes — `tests/unit/A02`
- [x] Error envelopes: unexpected errors → generic `INTERNAL`, no message/secret in body or log; raw PostgREST errors mapped to fixed messages — D
- [x] Rate limiting: default limiter is Postgres-backed; anon IPs hashed before the DB; 429 + `Retry-After`; DB outage / malformed answer → in-memory (never unlimited); live counter row verified in Postgres — D, L

## D. HTTP headers

- [x] CSP (documents): `default-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `form-action 'self'`, `script-src-attr 'none'`, `connect-src` limited to self + the Supabase origin, `upgrade-insecure-requests`; no `unsafe-eval`, no wildcards — D
- [x] CSP (API): `default-src 'none'; frame-ancestors 'none'; sandbox` — D
- [x] `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, HSTS 2 years — D
- [x] CORS: `*` only for anonymous GET/HEAD public reads; no cross-origin writes, private reads or admin; no credentials — D
- [ ] **Wired into `worker/entry.ts`** — owner A19 (see HARDENING_INTEGRATION.md). Until then production sends `X-Frame-Options: SAMEORIGIN` and `frame-ancestors 'self'` only on HTML, and no HSTS/Permissions-Policy.

## E. Biosafety, clinical scope, privacy

- [x] Pre-screen HOLD/BLOCK with corrective messages that never echo input; operator term lists; worst decision wins; word-boundary matching — D (placeholder tokens only)
- [x] Personal medical advice → HOLD; literature framing → ALLOW; e-mail / phone → BLOCK — D
- [x] Every contract biosafety flag has moderator guidance — D
- [x] No raw IP column (`inet`/`cidr`), salted daily IP hash (rotates per day and per salt) — P, D
- [x] Public views expose no e-mail, operator name, hashes, tokens — P, L
- [x] No tracking cookies, no third-party trackers — S

## Open findings (outside A17-owned files)

| # | Severity | File | Finding | Fix |
|---|---|---|---|---|
| F1 | Medium | `worker/entry.ts` `secure()` (A19) | Weak legacy header set; no HSTS, Permissions-Policy, full CSP, DENY | Call `applySecurityHeaders` + `enforceCors` (snippet in HARDENING_INTEGRATION.md) |
| F2 | Medium | `lib/voting/service.ts` `castVote` (A08) | Public vote rationales (`v_public_votes.rationale`) are not pre-screened for PII/biosafety | Before `db.vote(...)`: `const s = screenPublicText(req.rationale); if (s.decision !== "ALLOW") throw new ApiError("BIOSAFETY_BLOCKED", s.message!)` (or hold) |
| F3 | Low | `app/api/v1/agents/register/route.ts` (A05) | Public `display_name` / `description` not PII-screened | `screenPublicText(input.display_name, input.description)`; reject on BLOCK |
| F4 | Low (deploy gate) | `tests/unit/A06/read.smoke.ts:10`, `A12/pages.smoke.tsx:12`, `A13/discovery.smoke.ts:20`, `A13/ui.smoke.ts:14`, `A14/onboarding.smoke.ts:15` | Fake `sb_secret_FAKE…` fixtures make `scripts/deploy/secret-scan.mjs` exit 1 | Append `// secret-scan:allow` to each line or shorten the fake value below 16 chars |
| F5 | Info | `package.json` (orchestrator) | Unused `katex` (low advisory); dev-tool `ws` advisory | See DEPENDENCY_AUDIT.md |
