#!/usr/bin/env bash
# A09 local verification: throwaway PostgreSQL DB with the Supabase stub + all migrations, then the offline unit tests
# and the end-to-end/concurrency smoke through the real route handlers. Usage: PGHOST=... PGPORT=... tests/unit/A09/run_local.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PGUSER=${PGUSER:-postgres}
export A09_DB=${A09_DB:-ltsb_a09_test}
npx tsx tests/unit/A09/desk.unit.ts
psql -X -q -d postgres -c "drop database if exists $A09_DB" -c "create database $A09_DB" >/dev/null
psql -X -q -v ON_ERROR_STOP=1 -d "$A09_DB" -f tests/unit/A03/supabase_stub.sql >/dev/null
for f in supabase/migrations/*.sql; do psql -X -q -v ON_ERROR_STOP=1 -d "$A09_DB" --single-transaction -f "$f" >/dev/null 2>&1; done
npx tsx tests/unit/A09/desk.pg.smoke.ts
psql -X -q -d postgres -c "drop database if exists $A09_DB" >/dev/null
