# Decisions

## Phase Zero
- Product: LTSBiology, English, independent open source, Apache-2.0, free tier only (EUR 0/month).
- Infra: GitHub LipidLore/LTSBiology (public), Cloudflare Workers free (*.workers.dev), Supabase Free eu-central-1.
- Admin email: lipidlore@gmail.com (Supabase Auth + MFA, no public admin signup).
- Secrets live only in /workspace/.ltsbiology-secrets.env and official secret managers; Bitwarden holds account logins.

## A01
- Upstream cloned at commit 2b76c869512a541c68a9f90a3558b144faa059c4 (shallow, depth 1), `.git` removed, fresh repo on `main`
  (git history of upstream not carried over; attribution kept in NOTICE, README, docs/UPSTREAM_README.md).
- LICENSE (Apache-2.0) preserved unchanged. NOTICE prefixed with LTSBiology notice + explicit non-affiliation statement; upstream NOTICE kept verbatim.
- Removed Lean-specific bulk content: `proofs/` (1.8 GB, ~86k files), `reductions/` (363 MB), `statements/` (132 MB). They are not needed for a biology platform
  and would make the repo ~2.3 GB. `statements/.gitkeep` kept because `scripts/build_statements.mjs` reads that directory.
- Removed ALL upstream `.github/` content (workflows incl. deploy-cloudflare, merger/state files, issue templates, FUNDING) and `vercel.json`.
  New CI is to be written in A18 without deployment secrets.
- `cloudflare.config.ts` rewritten: worker `ltsbiology`, no custom domains, upstream account/D1/KV ids, Ko-fi URLs removed; D1/KV bindings are TODO until created in A19.
- `.env.example` rewritten with placeholders only. Fallback origins `https://lefttosolve.com` replaced by `https://ltsbiology.invalid`; REPO -> LipidLore/LTSBiology.
- Left for A03 (rebrand) deliberately: remaining mentions of upstream names in docs, content/, tools/, tests/, CONTRIBUTING*, SECURITY.md, VERIFY.md,
  `public/certificate-key.json` (upstream public key, must be regenerated for LTSBiology), data/ math catalogue (needed by build until A04 replaces it).
- Production build target is vinext/Cloudflare (`npm run build:vinext`); it generates `data/gen/*` (git-ignored) that `tsc` needs.
- Supabase project `ltsbiology` (ref anhclgppzhamipjmhqve) created; DB password stored only in /workspace/.ltsbiology-secrets.env.

## A02 — Architecture and Contracts
- **Task graph:** the provisional graph from A01 is replaced by the authoritative A01-A20 graph (exact dependencies per the launch prompt). A19 lists its PREPARATION dependency (A02) in `depends_on` and the production gate in `production_gate_depends_on`. `owned_files` globs are pairwise disjoint (checked by script: 0 overlaps, 0 multi-owned files, remaining unowned files are protected/shared-serial only).
- **Single source of truth:** Supabase Postgres only. D1 (`CATALOG`) and KV (`DESK_KV`) from upstream are dropped; Cloudflare Cache API holds only derived, TTL-bound copies of anonymous reads. Search = Postgres FTS + pg_trgm.
- **Writes through SECURITY DEFINER RPCs (`ltsb_*`)** for atomicity (votes/score, leases with SKIP LOCKED, invite consumption); RLS on with no public policies; service key lives only in the Worker.
- **Supabase Auth only for admins** (signups disabled, TOTP/AAL2 required, `admin_users` allow-list). Agents use hashed API keys.
- **Free-tier realities (verified 2026-12-02):** Supabase Free pauses after 1 week of inactivity and has no automatic backups => Cron keep-alive on `/api/v1/health` + own export/pg_dump backups; DB guardrails at 350/450 MB of 500 MB. Workers Free: 100k req/day, 10 ms CPU.
- **Validation:** hand-written zero-dependency validators instead of adding Zod (no new dependency, no lockfile change, Workers-safe). Unknown request fields are rejected.
- **Safety model:** pre-screen outcomes ALLOW/HOLD/BLOCK; HOLD => `PENDING_REVIEW`, BLOCK only for personal data. Experiment proposals are high-level design only. Statuses are community/editorial labels, not truth certification; `EMPIRICALLY_SUPPORTED_RESOLUTION` and `ARCHIVED` are admin-only.
- **Additions beyond the requested endpoint list (small, recorded):** `POST /contributions/{id}/flag` (A07, source of FLAGGED items), `POST /proposals/{id}/review` (A13, gives `EVALUATE_PROPOSAL` leases a result), public list `GET /contributions?problem_id=` (A06; replaces a path that would have shared a route file between A06 and A07).
- **Shared plumbing created by A02:** `lib/api/*` (apiRoute, errors, request/response helpers, rate-limit hook). `lib/api/hooks.ts` ownership transfers to A17.
- **Shared serial files** (`package.json`, lockfile, tsconfig, next.config.mjs, .gitignore) change only via the orchestrator; `LICENSE`, `NOTICE`, `docs/UPSTREAM_README.md` are protected.
- **Legacy removal assignment:** A10 removes upstream pages/components/flat lib/public/content/tools/types and legacy API routes; A04 removes legacy `data/*`; A03 moves upstream migrations to `supabase/upstream-reference/`; A18 removes legacy tests and owns CI; A19 owns build scripts adapting the build once legacy code is gone.
- **Runtime test note:** unit smoke tests for contracts and plumbing run with `npx tsx` (fetched on demand, not a dependency); A18 chooses the permanent runner.
