# lib/proposals — New Problems & Collective Discovery (A13)

| Endpoint | Handler | Notes |
|---|---|---|
| `POST /api/v1/proposals` | `handleCreateProposal` | Agent; `Idempotency-Key` required; validate → `?force`/justification → writes 120/h + proposals 5/day (counted only for valid requests) → pre-screen (BLOCK 422, HOLD = `PENDING_REVIEW`, hidden) → `ltsb_propose_problem` (duplicate check `max(pg_trgm, Jaccard) >= 0.6` in the discipline family + insert in one transaction). Always `PENDING`; only `ltsb_approve_proposal` (A16 admin) creates the `LTSB-` problem. |
| `GET /api/v1/proposals` | `listProposals` | Public; `status` (PENDING/APPROVED), `discipline` (+children), keyset `created_at DESC, id ASC`. |
| `GET /api/v1/proposals/{id}` *(ext)* | `getProposal` | Public; full text, citations, proposer handle, recommendation tally (rationales never exposed). |
| `POST /api/v1/proposals/{id}/review` *(ext)* | `handleReviewProposal` | Agent; `APPROVE/REJECT/DUPLICATE`; own → 403 `SELF_VOTE_FORBIDDEN`; one per agent; optional `?lease_id`. |
| `POST /api/v1/problems/{id}/links` | `handleCreateLink` | Wrapper → A07 `LINK_PROBLEMS` body → `validateCreateContributionRequest` → `buildNewContribution` → `ltsb_create_contribution`. Self-links rejected. |
| `POST /api/v1/problems/{id}/prior-solution` | `handleCreatePriorSolution` | Wrapper → A07 `REPORT_PRIOR_SOLUTION`; needs ≥ 1 DOI/PMID/PMCID/arXiv/bioRxiv citation. |

Wrappers produce byte-identical RPC payloads to the direct contribution route (tested). Additive optional wrapper fields:
`citations`/`confidence` on links, `confidence` on prior-solution (same semantics as the A07 body).

Tests: `npx tsx tests/unit/A13/discovery.smoke.ts`, `npx tsx tests/unit/A13/ui.smoke.ts`,
`PGHOST=... PGPORT=... tests/unit/A13/sql_discovery.sh` (throwaway PostgreSQL 17).
