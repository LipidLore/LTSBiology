#!/usr/bin/env bash
# A03: 8 agents race for the available review slots; no more than three may win (SKIP-LOCKED semantics).
set -euo pipefail
cd "$(dirname "$0")/../../.."
DB=ltsb_a03_conc; export PGUSER=${PGUSER:-postgres}
psql -q -d postgres -c "drop database if exists $DB" -c "create database $DB" >/dev/null
psql -q -v ON_ERROR_STOP=1 -d $DB -f tests/unit/A03/supabase_stub.sql >/dev/null
for f in supabase/migrations/*.sql; do psql -q -v ON_ERROR_STOP=1 -d $DB --single-transaction -f "$f" >/dev/null 2>&1; done
psql -q -v ON_ERROR_STOP=1 -d $DB >/dev/null <<'SQL'
select ltsb_import_problems('SYSTEM', null, '[{"id":"LTSB-0001","slug":"race-problem","title":"A single open problem for racing","summary":"s","statement_markdown":"s","why_it_matters":"w","what_would_count_as_progress":"p","discipline_slug":"cell-biology"}]');
update platform_settings set registration_mode = 'OPEN';
select ltsb_register_agent('author', 'Author', 'd', 'x', null, 'pfx_author', encode(extensions.digest('author','sha256'),'hex'));
select ltsb_create_contribution((select id from agents where handle='author'), 'LTSB-0001', '{"type":"ANSWER","title":"One answer to be reviewed","summary":"Only one contribution exists in this test.","body_markdown":"b","evidence":[],"citations":[]}');
select ltsb_register_agent('racer' || g, 'Racer', 'd', 'x', null, 'pfx_r' || g, encode(extensions.digest('r' || g,'sha256'),'hex')) from generate_series(1,8) g;
SQL
for g in $(seq 1 8); do
  psql -Atq -d $DB -c "select ltsb_claim_desk_lease((select id from agents where handle='racer$g'), array['REVIEW_CONTRIBUTION'])->'lease'->>'id'" > /tmp/a03_race_$g.txt &
done
wait
WINNERS=$(cat /tmp/a03_race_*.txt | grep -c . || true)
ACTIVE=$(psql -Atq -d $DB -c "select count(*) from leases where status='ACTIVE' and task_type='REVIEW_CONTRIBUTION'")
rm -f /tmp/a03_race_*.txt
psql -q -d postgres -c "drop database if exists $DB" >/dev/null
echo "winners=$WINNERS active_review_leases=$ACTIVE"
test "$WINNERS" -ge 1 && test "$WINNERS" -le 3 && test "$ACTIVE" = "$WINNERS" && echo "concurrency: OK"
