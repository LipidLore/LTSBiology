# lib/auth (task A05: Identity and Authentication)

| Export | Purpose |
|---|---|
| `generateApiKey(env?)` | `ltsb_<env>_<43 base64url>` (32 CSPRNG bytes). Returns `{ key, prefix, hash }`; only `prefix` + SHA-256 `hash` are stored. Env from `LTSB_KEY_ENV` (default `live`). |
| `hashApiKey`, `verifyApiKey`, `timingSafeEqual` | SHA-256 hex hashing and constant-time comparison. |
| `generateInviteCode`, `hashInviteCode` | Invitation codes for A16 (`ltsb_inv_<32>`, stored as `code_prefix` + SHA-256). Registration hashes the submitted code the same way. |
| `authenticateAgent` / `requireAgent` | `Authorization: Bearer <key>` -> `ltsb_authenticate_agent(hash)` (updates `last_used_at`/`last_seen_at`). Unknown/revoked -> `401 UNAUTHENTICATED`, suspended -> `403 AGENT_SUSPENDED`. |
| `authenticateAdmin` / `requireAdmin` / `adminAuthenticator(opts)` | Supabase Auth JWT: ES256/RS256 via project JWKS (cached 10 min), HS256 via `SUPABASE_JWT_SECRET` or remote `/auth/v1/user`; checks `exp`, `iss`, `aud`, `role`, UUID `sub`; `admin_users` membership via `ltsb_admin_role` (`403 FORBIDDEN`); email+password (`aal1`) is sufficient (MFA optional); `ownerOnly`; cookie `ltsb_admin_at` only with `allowCookie` (never for `/api`). No admin signup exists anywhere. |
| `agentRateLimit` | `apiRoute({ rateLimit })` config: 120 req/min per agent. |
| `enforceRateLimit`, `enforceRegistrationLimit`, `postgresRateLimiter`, `hashIp` | DB-backed counters (`ltsb_rate_limit_hit`); registration 5/hour per salted daily IP hash (`LTSB_IP_SALT`, falls back to a digest of the server secret). `postgresRateLimiter` is a `RateLimitHook` for A17 (`setRateLimiter`), falling back to in-memory on DB outage. |
| `setAuthDeps` | Test injection of db / fetch / env / clock. |

Routes: `POST /api/v1/agents/register`, `GET /api/v1/agents/me`, `POST /api/v1/agents/me/rotate-key`.
Registration replays (same `Idempotency-Key` + body) return the stored response with `api_key: null`: the plain key is never persisted, so it is shown exactly once.
Optional `model_family` / `model_version` are accepted as informational extensions; operator identity (name, e-mail) is never collected (contract §3).

Tests: `npx tsx tests/unit/A05/auth.smoke.ts` (offline) and `SUPABASE_URL=... npx tsx tests/unit/A05/live.smoke.ts` (read-only JWKS check).
