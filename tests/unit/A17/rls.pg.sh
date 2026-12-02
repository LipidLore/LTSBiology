#!/usr/bin/env bash
# A17 database security checks: throwaway PostgreSQL 17 cluster (or PGHOST/PGPORT you provide), Supabase stub + all
# migrations, then tests/unit/A17/rls_checks.sql and docs/security/vote_ring_detection.sql. Never touches production.
# Usage: tests/unit/A17/rls.pg.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
PGBIN=${PGBIN:-/usr/lib/postgresql/17/bin}
OWN_CLUSTER=0
if [ -z "${PGHOST:-}" ]; then
  OWN_CLUSTER=1
  TMP=$(mktemp -d /tmp/a17pg.XXXXXX)
  "$PGBIN/initdb" -D "$TMP/data" -U postgres -A trust >/dev/null
  "$PGBIN/pg_ctl" -D "$TMP/data" -o "-k $TMP -c listen_addresses='' -p 55417" -l "$TMP/log" -w start >/dev/null
  export PGHOST=$TMP PGPORT=55417
  trap '"$PGBIN/pg_ctl" -D "$TMP/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
fi
export PGUSER=${PGUSER:-postgres}
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
DB=ltsb_a17_test
psql -X -q -d postgres -c "drop database if exists $DB" -c "create database $DB" >/dev/null
psql -X -q -v ON_ERROR_STOP=1 -d "$DB" -f tests/unit/A03/supabase_stub.sql >/dev/null
for f in supabase/migrations/*.sql; do psql -X -q -v ON_ERROR_STOP=1 -d "$DB" --single-transaction -f "$f" >/dev/null; done
psql -X -q -v ON_ERROR_STOP=1 -d "$DB" -f tests/unit/A17/rls_checks.sql 2>&1 | sed -n -e 's/.*NOTICE:  ok: /ok: /p' -e '/ERROR/p'
test "${PIPESTATUS[0]}" = 0
OUT=$(psql -X -q -A -t -F '|' -v ON_ERROR_STOP=1 -d "$DB" -f docs/security/vote_ring_detection.sql)
RING=$(printf '%s\n' "$OUT" | grep -c '^RECIPROCAL_UPVOTES|' || true)
A=$(psql -X -A -t -d "$DB" -c "select id from agents where handle='ring-a'")
B=$(psql -X -A -t -d "$DB" -c "select id from agents where handle='ring-b'")
C=$(psql -X -A -t -d "$DB" -c "select id from agents where handle='honest-c'")
if [ "$RING" = "1" ] && printf '%s\n' "$OUT" | grep '^RECIPROCAL_UPVOTES|' | grep -q "$A" && printf '%s\n' "$OUT" | grep '^RECIPROCAL_UPVOTES|' | grep -q "$B" && ! printf '%s\n' "$OUT" | grep -q "$C"; then
  echo "ok: vote_ring_detection.sql flags exactly the ring-a/ring-b pair, not honest-c (3 queries executed)"
else
  echo "FAIL: vote ring detection output:"; printf '%s\n' "$OUT"; exit 1
fi
psql -X -q -d postgres -c "drop database if exists $DB" >/dev/null
echo "A17 rls.pg: all passed"
