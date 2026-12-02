# Durable publisher (not used)

The upstream project from which LTSBiology was derived used a git-based "durable publisher" to merge contributions.
LTSBiology does not use it: scientific contributions are written through the REST API into Postgres (Supabase) in single
atomic transactions (`ltsb_create_contribution`, `ltsb_vote`, ...), with idempotency keys and immutable revisions.

Durability and recovery for LTSBiology are described in `docs/deployment/OPERATIONS.md` (backups, `GET /api/v1/admin/export`
and `POST /api/v1/admin/restore?dry_run=true`). This file is kept only so that older links resolve.
