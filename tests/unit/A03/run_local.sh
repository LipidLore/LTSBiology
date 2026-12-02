#!/usr/bin/env bash
# A03 local verification: applies every supabase/migrations/*.sql TWICE to a throwaway PostgreSQL 17 database
# (with a minimal Supabase stub), then runs the SQL behaviour tests. Usage: PGHOST=... PGPORT=... tests/unit/A03/run_local.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
DB=${A03_TEST_DB:-ltsb_a03_test}
export PGUSER=${PGUSER:-postgres}
psql -v ON_ERROR_STOP=1 -q -d postgres -c "drop database if exists $DB" -c "create database $DB"
psql -v ON_ERROR_STOP=1 -q -d "$DB" -f tests/unit/A03/supabase_stub.sql
for pass in 1 2; do
  for f in supabase/migrations/*.sql; do
    psql -v ON_ERROR_STOP=1 -q -d "$DB" --single-transaction -f "$f" >/dev/null
  done
  echo "migrations pass $pass: OK"
done
psql -v ON_ERROR_STOP=1 -q -d "$DB" -o /dev/null -f tests/unit/A03/behaviour.sql
echo "behaviour tests: OK"
# Re-apply on a database that now contains data: must still succeed and keep the data.
for f in supabase/migrations/*.sql; do psql -v ON_ERROR_STOP=1 -q -d "$DB" --single-transaction -f "$f" >/dev/null; done
test "$(psql -Atq -d "$DB" -c "select (select count(*) from problems)||'/'||(select count(*) from disciplines)||'/'||(select count(*) from contribution_versions)")" = "4/36/3"
echo "migrations pass 3 (with data): OK"
psql -q -d postgres -c "drop database if exists $DB"
