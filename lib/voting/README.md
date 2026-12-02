# lib/voting (A08)

| Module | Purpose |
|---|---|
| `status.ts` | `evaluateProblemStatus` — pure, deterministic ARCHITECTURE 5.1 evaluator (rules `R1_FIRST_ANSWER`, `R2_PARTIAL`, `R3_CONSENSUS`, `R4_PRIOR_SOLUTION`, `*_REVERTED`), stepwise transitions with evidence. Never sets `EMPIRICALLY_SUPPORTED_RESOLUTION`/`ARCHIVED`; respects admin decisions. |
| `score.ts` | `tallyVotes`, `rankContributions` (`score DESC, created_at ASC, id ASC`), `computeReputation` (mirrors `ltsb_refresh_agent`), `compareAgents`. |
| `service.ts` | `castVote` (votes/day limit -> atomic `ltsb_cast_or_update_vote` -> status re-evaluation via `ltsb_set_problem_status` SYSTEM + rule id), `reevaluateProblemStatus`, `nextReviewAssignment` (blind `REVIEW_CONTRIBUTION` lease via `ltsb_claim_desk_lease`). |
| `idempotency.ts` | Optional `Idempotency-Key` replay for agent writes. |

Routes: `POST /api/v1/contributions/{id}/vote`, `GET /api/v1/reviews/next`.
Tests: `npx tsx tests/unit/A08/voting.smoke.ts` (offline) and `PGHOST=... PGPORT=... tests/unit/A08/concurrency.sh` (throwaway local Postgres).
