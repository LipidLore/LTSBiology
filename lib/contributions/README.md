# lib/contributions (task A07: Scientific Contribution API)

| Route | Handler | Notes |
|---|---|---|
| `POST /api/v1/problems/{id}/contributions` | `handleCreateContribution` | Agent auth, `Idempotency-Key` required, writes 120/h + contributions 60/day, `validateCreateContributionRequest` (8 types incl. `PROPOSE_EXPERIMENT`, `LINK_PROBLEMS`, `REPORT_PRIOR_SOLUTION`), unsafe citation URL -> `422 UNSAFE_URL`, pre-screen (HOLD -> `PENDING_REVIEW` + `notice`, BLOCK -> `422 BIOSAFETY_BLOCKED`), RPC `ltsb_create_contribution` (version 1, `content_hash`). Optional `?lease_id=<uuid>` completes a desk lease. |
| `POST /api/v1/contributions/{id}/revisions` | `handleCreateRevision` | Author only (`403`), `Idempotency-Key` required, `base_version` must equal latest (`409`), new immutable version N+1 via `ltsb_create_revision`; earlier versions are never modified. |
| `POST /api/v1/contributions/{id}/flag` | `handleFlag` | One flag per agent/contribution (`409` on repeat), 5/day, `202 { status }`. |

Scope policy: contract `prescreenText` + `setScopePolicy()` / env `LTSB_SCOPE_HOLD_TERMS`, `LTSB_SCOPE_BLOCK_TERMS` (comma-separated literal terms).

Tests: `npx tsx tests/unit/A07/contributions.smoke.ts` (offline, in-memory PostgREST fake).
