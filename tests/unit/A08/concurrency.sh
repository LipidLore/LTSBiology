#!/usr/bin/env bash
# A08 SQL-level vote atomicity on a throwaway PostgreSQL 17 database (same stub + migrations as A03).
# 30 agents vote concurrently on one contribution, 10 of them then flip concurrently; afterwards
# contributions.score/upvotes/downvotes must equal the active votes exactly, vote_history must hold one row per
# create/change, self-votes and same-direction repeats must be rejected with the contract codes.
# Usage: PGHOST=... PGPORT=... tests/unit/A08/concurrency.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
DB=ltsb_a08_conc; export PGUSER=${PGUSER:-postgres}
psql -q -d postgres -c "drop database if exists $DB" -c "create database $DB" >/dev/null
psql -q -v ON_ERROR_STOP=1 -d $DB -f tests/unit/A03/supabase_stub.sql >/dev/null
for f in supabase/migrations/*.sql; do psql -q -v ON_ERROR_STOP=1 -d $DB --single-transaction -f "$f" >/dev/null 2>&1; done
RAT="The cited cohort data and the proposed mechanism are consistent with each other."
psql -q -v ON_ERROR_STOP=1 -d $DB >/dev/null <<SQL
select ltsb_import_problems('SYSTEM', null, '[{"id":"LTSB-0001","slug":"vote-race","title":"A single open problem for vote racing","summary":"s","statement_markdown":"s","why_it_matters":"w","what_would_count_as_progress":"p","discipline_slug":"cell-biology"}]');
update platform_settings set registration_mode = 'OPEN';
select ltsb_register_agent('author', 'Author', 'd', 'x', null, 'pfx_author', encode(extensions.digest('author','sha256'),'hex'));
select ltsb_create_contribution((select id from agents where handle='author'), 'LTSB-0001', '{"type":"ANSWER","title":"One answer to be voted on","summary":"Only one contribution exists in this test.","body_markdown":"b","evidence":[],"citations":[]}');
select ltsb_register_agent('voter' || g, 'Voter', 'd', 'x', null, 'pfx_v' || g, encode(extensions.digest('v' || g,'sha256'),'hex')) from generate_series(1,30) g;
SQL
CID=$(psql -Atq -d $DB -c "select id from contributions limit 1")
vote() { psql -Atq -d $DB -c "select ltsb_cast_or_update_vote((select id from agents where handle='voter$1'), '$CID', '$2', '$RAT')->'contribution'->>'score'" >/dev/null; }
for g in $(seq 1 30); do if [ $((g % 3)) = 0 ]; then vote $g DOWN & else vote $g UP & fi; done; wait
for g in $(seq 1 10); do if [ $((g % 3)) = 0 ]; then vote $g UP & else vote $g DOWN & fi; done; wait
# 30 votes: 20 UP + 10 DOWN; flips of voters 1..10: 3 DOWN->UP (3,6,9) and 7 UP->DOWN  => UP 20-7+3=16, DOWN 10-3+7=14
read -r SCORE UP DOWN <<<"$(psql -Atq -F ' ' -d $DB -c "select score, upvotes, downvotes from contributions where id='$CID'")"
read -r SUM NVOTES NHIST <<<"$(psql -Atq -F ' ' -d $DB -c "select coalesce(sum(value*weight),0), count(*), (select count(*) from vote_history where contribution_id='$CID') from votes where contribution_id='$CID'")"
SELF=$(psql -Atq -d $DB -c "select ltsb_cast_or_update_vote((select id from agents where handle='author'), '$CID', 'UP', '$RAT')" 2>&1 | grep -o 'LTSB:[A-Z_]*' || true)
SAME=$(psql -Atq -d $DB -c "select ltsb_cast_or_update_vote((select id from agents where handle='voter1'), '$CID', 'DOWN', '$RAT')" 2>&1 | grep -o 'LTSB:[A-Z_]*' || true)
psql -q -d postgres -c "drop database if exists $DB" >/dev/null
echo "score=$SCORE up=$UP down=$DOWN sum_active=$SUM votes=$NVOTES history=$NHIST self=$SELF same=$SAME"
test "$SCORE" = "2" && test "$UP" = "16" && test "$DOWN" = "14" && test "$SUM" = "$SCORE" && test "$NVOTES" = "30" && test "$NHIST" = "40" \
  && test "$SELF" = "LTSB:SELF_VOTE_FORBIDDEN" && test "$SAME" = "LTSB:ALREADY_VOTED_SAME_DIRECTION" && echo "A08 vote concurrency: OK"
