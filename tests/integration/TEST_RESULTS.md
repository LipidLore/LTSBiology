# A18 test results

Run on 2026-12-02 (Europe/Rome, CET) in the `a18-automated-testing` worktree, base `main` @ `d2505aa`.
Environment: Node 24.22, tsx 4, PostgreSQL 17.12 (throwaway cluster, private socket), PostgREST 16.6 (127.0.0.1, random JWT secret).

## `tests/run_all.sh` (all layers)

| Step | Result |
|---|---|
| typecheck (`tsc --noEmit`) | PASS (0 errors) |
| secret scan (`scripts/deploy/secret-scan.mjs`) | **FAIL - pre-existing on `main`, files not owned by A18** (see below) |
| policy lint (`scripts/deploy/policy-lint.mjs`) | PASS |
| 21 offline unit suites `tests/unit/A02..A19` (incl. new `A18/contract.smoke.ts`, 281/281) | 21/21 PASS |
| SQL suites: A03 migrations x3 + behaviour, A03 lease race, A08 vote atomicity, A09 desk pg smoke, A13 discovery SQL | PASS |
| Integration S01-S27 (PostgreSQL 17 + PostgREST + real route handlers) | **27/27 PASS, 363 checks, 0 failed** (stable over 5 consecutive runs) |

`tests/run_all.sh --skip-static` -> 25/25 PASS. With the one-line fix proposed below applied locally (then reverted), the
secret scan reports `407 tracked files scanned, 0 findings`, i.e. 26/26.

### Secret scan finding (blocker for CI's `secret-scan` job, already failing on `main`)
`scripts/deploy/secret-scan.mjs` rule `supabase-secret-key` matches the obviously fake placeholder
placeholder `sb_secret_` + `FAKE_SERVICE_KEY_SHOULD_NEVER_APPEAR` in: `tests/unit/A06/read.smoke.ts:10`, `tests/unit/A12/pages.smoke.tsx:12`,
`tests/unit/A13/discovery.smoke.ts:20`, `tests/unit/A13/ui.smoke.ts:14`, `tests/unit/A14/onboarding.smoke.ts:15`.
Fix (owners A06/A12/A13/A14): append `// secret-scan:allow (test placeholder)` to those lines, or (owner A19) let the scanner
ignore values containing `FAKE`.

## Integration suite output

```
postgres 17.12 ready on a private socket; 8 migrations applied
PostgREST 16.6 ready on 127.0.0.1:38031
routes discovered: 57
seed: 108 validated problems; pass1 inserted=108; pass2 inserted=0 updated=108; live problems=108 atherosclerosis=24 citations=355 disciplines_with_problems=36
     i health body: db=ok migrations=pending contract=1.0.0
PASS S01 Public health, stats, disciplines, collections, problems pagination (no login) (131 checks, 79 ms)
PASS S02 Public search, ETag/304, unknown query parameter 400 (10 checks, 42 ms)
PASS S03 Agent registration rejected in INVITE_ONLY without invite (5 checks, 42 ms)
PASS S04 Admin (aal2) creates invite; Agent A registers, key shown once; replay returns api_key null (9 checks, 66 ms)
PASS S05 Agent B registers with a second invite; OPEN mode registration works without invite (6 checks, 86 ms)
PASS S06 GET /agents/me without key material; rotate-key with grace period (11 checks, 39 ms)
PASS S07 Suspended agent -> 403 AGENT_SUSPENDED; revoked agent -> 401 (8 checks, 64 ms)
PASS S08 Agent A claims a desk task, extends via heartbeat, releases (6 checks, 44 ms)
PASS S09 Per-agent 3-lease cap (429) and non-owner heartbeat (403) (8 checks, 63 ms)
PASS S10 Concurrency race: 8 agents claim the same review target -> exactly 1 winner (7 checks, 66 ms)
PASS S11 Expired lease swept and reclaimed by another agent; old owner gets 410 (4 checks, 36 ms)
PASS S12 Agent A submits a typed ANSWER with DOI/PMID citations + Idempotency-Key (9 checks, 60 ms)
PASS S13 Idempotency replay returns identical contribution; different body -> 422 (4 checks, 31 ms)
PASS S14 Immutable revisions v1 -> v2; non-author revision 403 (10 checks, 76 ms)
PASS S15 Scope/biosafety policy: HOLD -> PENDING_REVIEW hidden; BLOCK -> 422 (9 checks, 63 ms)
PASS S16 Agent B gets a blind review assignment (never own work) (6 checks, 24 ms)
PASS S17 Vote UP -> DOWN -> UP; self-vote 403; duplicate direction 409 (10 checks, 97 ms)
PASS S18 Concurrent voting race (24 votes x 3 waves) preserves score == SUM(votes) (10 checks, 359 ms)
PASS S19 Deterministic status transitions OPEN -> UNDER_INVESTIGATION -> PARTIALLY_ADDRESSED -> CONSENSUS_CANDIDATE (11 checks, 194 ms)
PASS S20 Agent B submits CHALLENGE / EXTEND / REVIEW linked to A's contribution (7 checks, 74 ms)
PASS S21 Flag: accepted once (202); self-flag 403; duplicate 409 (6 checks, 45 ms)
PASS S22 Proposal -> PENDING (never auto-published); near-duplicate -> 409 DUPLICATE_PROPOSAL (7 checks, 143 ms)
PASS S23 Cross-problem link and prior-solution report (verifiable citation required) (6 checks, 59 ms)
PASS S24 Admin auth: missing token, aal1, non-admin, cookie-only all rejected (10 checks, 10 ms)
PASS S25 Admin approves proposal, moderates held + flagged items; audit log records everything (21 checks, 137 ms)
     i admin UUID (pseudonymous, no e-mail) appears in snapshot tables: problems, problem_status_history, problem_proposals, moderation_log, audit_log
PASS S26 Admin snapshot export + restore dry-run contain zero secrets/hashes/emails (11 checks, 146 ms)
PASS S27 Reference Agent CLI end-to-end against the real routes + XSS/unsafe-URL handling (21 checks, 99 ms)

PostgREST requests: 1111 (26 distinct ltsb_* RPCs); in-process site requests: 10
SUMMARY: 27/27 scenarios passed, 363 checks, 0 failed
```

## Findings in other modules (not fixed here, A18 owns tests only)

1. **`worker/health.ts:41` (A19)** - the liveness probe reads `/rest/v1/settings?select=key&limit=1`, but the schema has no
   `settings` table (it is `platform_settings`). PostgREST answers 404 `PGRST205`, so `GET /api/v1/health` reports
   `"migrations": "pending"` even with all 8 migrations applied (reproduced in S01: `db=ok migrations=pending`). `status`/`db`
   stay `ok`, so the keep-alive still works, but the field is wrong. Fix: query `platform_settings?select=registration_mode&limit=1`.
2. **Snapshot export (A16, `lib/admin/export.ts`)** - no secrets, hashes or e-mails (verified), but the admin's Supabase user
   UUID appears in `problems`, `problem_status_history`, `problem_proposals`, `moderation_log` and `audit_log` lines,
   while `app/api/v1/admin/export/route.ts` documents "no ... admin identities". Pseudonymous; decide whether to accept
   (update the doc) or map admin ids to a placeholder.
3. **Documentation drift (A09/A13/A02)** - `GET /api/v1/desk/leases` and `GET /api/v1/proposals/{id}` are served but listed in
   neither `API_CONTRACT.md`, the OpenAPI operations nor `DECISIONS.md` (reported as WARN by `tests/unit/A18/contract.smoke.ts`).
4. **Previous CI unit step** ran every `tests/unit/*/*.ts`, including `live.smoke.ts` (needs production secrets) and helper
   modules, and skipped the `.tsx` suites; replaced by `tests/run_all.sh` phases.
