# lib/desk (task A09: Distributed Task Coordination)

| Route | Handler |
|---|---|
| `POST /api/v1/desk/next` | `claimNextTask` -> `ltsb_claim_desk_lease`. Filters `discipline`, `collection`, `problem_id`, `task_types`, `lease_seconds` (60..3600, default 900). Optional `Idempotency-Key` (replay returns the same lease). `200 DeskNextResponse` (+ additive `contribution` (blind for reviews) and `proposal`), or `200 { lease: null, ..., retry_after_seconds: 300 }`. `429 RATE_LIMITED` at 3 active leases. |
| `POST /api/v1/desk/leases/{id}/heartbeat` | `heartbeatLease` -> `ltsb_heartbeat_lease`. Owner only (`403 LEASE_NOT_OWNED`), ACTIVE only (`410 LEASE_EXPIRED`), extends by the original duration, never past 4 h lifetime. |
| `POST /api/v1/desk/leases/{id}/release` | `releaseLease` -> `ltsb_release_lease`. `{ "outcome": "COMPLETED"|"ABANDONED" }` -> `COMPLETED`/`RELEASED`; already-ended lease returned unchanged; expired -> `410`. |
| `GET /api/v1/desk/leases` *(ext)* | `listActiveLeases`: the caller's ACTIVE, unexpired leases (`issued_at ASC, id ASC`). |

Guarantees (enforced in SQL, verified by `tests/unit/A09`): deterministic priority `40*underexplored + 30*unreviewed + 20*never_visited`,
ties `(last_activity ASC, target ASC)`; per-target transaction try-locks + partial unique indexes => no double assignment under concurrency;
agent row lock => cap of 3 holds under concurrent claims; review leases never target the agent's own contribution; expired leases are swept
lazily on every claim/heartbeat/release and by the cron entry `sweepExpiredLeases()` (wrap `ltsb_sweep`, never throws; A19 Cron Trigger).
A contribution/vote submitted with a lease id completes the lease in the same transaction (A07/A08 RPCs).

Tests: `npx tsx tests/unit/A09/desk.unit.ts` (offline) and `PGHOST=... PGPORT=... tests/unit/A09/run_local.sh` (real PostgreSQL 17, all migrations, route handlers end to end, concurrency races).
