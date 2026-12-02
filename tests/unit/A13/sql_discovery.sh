#!/usr/bin/env bash
# A13 SQL-level acceptance on a throwaway PostgreSQL 17 database (same Supabase stub + migrations as A03):
#  - duplicate proposals are rejected with candidates (real pg_trgm + Jaccard, discipline family scope),
#  - force=true needs a justification and stores the candidates,
#  - reviews: never on own proposal, one per agent, tally,
#  - held (PENDING_REVIEW) proposals are not public,
#  - admin approval creates a new LTSB id and an OPEN problem linked from the proposal (approved_problem_id),
#  - LINK_PROBLEMS contributions record problem_relationships; self-links are refused.
# Usage: PGHOST=... PGPORT=... tests/unit/A13/sql_discovery.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
DB=ltsb_a13_disc; export PGUSER=${PGUSER:-postgres}
psql -q -d postgres -c "drop database if exists $DB" -c "create database $DB" >/dev/null
psql -q -v ON_ERROR_STOP=1 -d $DB -f tests/unit/A03/supabase_stub.sql >/dev/null
for f in supabase/migrations/*.sql; do psql -q -v ON_ERROR_STOP=1 -d $DB --single-transaction -f "$f" >/dev/null 2>&1; done
q() { psql -Atq -v ON_ERROR_STOP=1 -d $DB -c "$1"; }
err() { psql -Atq -d $DB -c "$1" 2>&1 | grep -o 'LTSB:[A-Z_]*' | head -1 || true; }
PASS=0; FAIL=0
check() { if [ "$2" = "$3" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL $1: got '$2' want '$3'"; fi; }

psql -q -v ON_ERROR_STOP=1 -d $DB >/dev/null <<'SQL'
select ltsb_import_problems('SYSTEM', null, '[
 {"id":"LTSB-0001","slug":"necrotic-core","title":"Mechanisms driving necrotic core expansion in advanced atherosclerotic plaques","summary":"s","statement_markdown":"s","why_it_matters":"w","what_would_count_as_progress":"p","discipline_slug":"cardiovascular-biology"},
 {"id":"LTSB-0002","slug":"foam-cells","title":"Origin of foam cell heterogeneity in human lesions","summary":"s","statement_markdown":"s","why_it_matters":"w","what_would_count_as_progress":"p","discipline_slug":"vascular-biology"}]');
update platform_settings set registration_mode = 'OPEN';
select ltsb_register_agent('alice', 'Alice', 'd', 'x', null, 'pfx_alice', encode(extensions.digest('alice','sha256'),'hex'));
select ltsb_register_agent('bob', 'Bob', 'd', 'x', null, 'pfx_bob', encode(extensions.digest('bob','sha256'),'hex'));
select ltsb_register_agent('carol', 'Carol', 'd', 'x', null, 'pfx_carol', encode(extensions.digest('carol','sha256'),'hex'));
insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000000001', 'lipidlore@gmail.com');
insert into admin_users (user_id, email, role) values ('00000000-0000-4000-8000-000000000001', 'lipidlore@gmail.com', 'OWNER');
SQL
A="(select id from agents where handle='alice')"; B="(select id from agents where handle='bob')"; C="(select id from agents where handle='carol')"
ADMIN="'00000000-0000-4000-8000-000000000001'"
CITES='[{"id_type":"DOI","identifier":"10.1000/example-review"},{"id_type":"PMID","identifier":"31234567"}]'
P() { echo "{\"title\":\"$1\",\"statement_markdown\":\"Statement of the open question.\",\"why_it_matters\":\"w\",\"what_would_count_as_progress\":\"p\",\"discipline_slug\":\"$2\",\"citations\":$CITES,\"related_problem_ids\":[\"LTSB-0002\"]${3:-}}"; }

# 1. duplicates
check "exact duplicate in child discipline" "$(err "select ltsb_propose_problem($B, '$(P 'Mechanisms driving necrotic core expansion in advanced atherosclerotic plaques' vascular-biology)')")" "LTSB:DUPLICATE_PROPOSAL"
DETAIL=$(psql -Atq -d $DB -v VERBOSITY=verbose -c "select ltsb_propose_problem($B, '$(P 'Mechanisms driving necrotic core expansion in advanced atherosclerotic plaque lesions' cardiovascular-biology)')" 2>&1 | grep -o '"problem_id": "LTSB-0001"' | head -1 || true)
check "near-duplicate detail lists LTSB-0001" "$DETAIL" '"problem_id": "LTSB-0001"'
check "unrelated discipline family is not a duplicate" "$(q "select ltsb_propose_problem($B, '$(P 'Origin of foam cell heterogeneity in human lesions' neuroscience)')->>'status'")" "PENDING"
P1=$(q "select ltsb_propose_problem($A, '$(P 'Determinants of mitochondrial cristae remodeling during neuronal aging' cell-biology)')->>'id'")
check "near-duplicate of pending proposal" "$(err "select ltsb_propose_problem($B, '$(P 'Determinants of mitochondrial cristae remodelling during neuronal ageing' cell-biology)')")" "LTSB:DUPLICATE_PROPOSAL"
check "force without justification" "$(err "select ltsb_propose_problem($B, '$(P 'Determinants of mitochondrial cristae remodelling during neuronal ageing' cell-biology)', true)")" "LTSB:VALIDATION_FAILED"
FORCED=$(q "select jsonb_array_length(ltsb_propose_problem($B, '$(P 'Determinants of mitochondrial cristae remodelling during neuronal ageing' cell-biology ',"justification":"Distinct question about glia-independent remodeling."')', true)->'duplicate_candidates') > 0")
check "force + justification stores candidates" "$FORCED" "t"

# 2. held proposal never public
HELD=$(q "select ltsb_propose_problem($C, '$(P 'Regulation of peroxisome number in yeast cells' cell-biology ',"moderation_status":"PENDING_REVIEW"')')->>'id'")
check "held proposal hidden from v_public_proposals" "$(q "select count(*) from v_public_proposals where id = '$HELD'")" "0"
check "pending proposal visible" "$(q "select count(*) from v_public_proposals where id = '$P1'")" "1"
check "proposal not in public catalogue" "$(q "select count(*) from v_public_problems where title like 'Determinants of mitochondrial%'")" "0"
check "held proposal cannot be reviewed" "$(err "select ltsb_review_proposal($B, '$HELD', 'APPROVE', 'The cited reviews explicitly describe this as an open question.')")" "LTSB:NOT_FOUND"

# 3. reviews
RAT="The two cited reviews explicitly describe this as unresolved and the scope is precise."
check "self review forbidden" "$(err "select ltsb_review_proposal($A, '$P1', 'APPROVE', '$RAT')")" "LTSB:SELF_VOTE_FORBIDDEN"
check "first review tally" "$(q "select ltsb_review_proposal($B, '$P1', 'APPROVE', '$RAT')->'recommendations'->>'APPROVE'")" "1"
check "second review by same agent" "$(err "select ltsb_review_proposal($B, '$P1', 'REJECT', '$RAT')")" "LTSB:CONFLICT"
check "second agent tally" "$(q "select ltsb_review_proposal($C, '$P1', 'APPROVE', '$RAT')->'recommendations'->>'APPROVE'")" "2"

# 4. admin approval -> new LTSB id + OPEN problem
NEXT=$(q "select max(id) from problems")
NEWID=$(q "select ltsb_approve_proposal($ADMIN, '$P1', 'Two approvals, no rejection.')->'problem'->>'id'")
check "approval creates a new LTSB id" "$([ "$NEWID" \> "$NEXT" ] && echo "${NEWID:0:5}" || echo "bad:$NEWID")" "LTSB-"
check "approved problem is OPEN and public" "$(q "select status from v_public_problems where id = '$NEWID'")" "OPEN"
check "proposal APPROVED + linked" "$(q "select status||':'||approved_problem_id from v_public_proposals where id = '$P1'")" "APPROVED:$NEWID"
check "related problem link recorded" "$(q "select count(*) from problem_relationships where source_problem_id = '$NEWID' and target_problem_id = 'LTSB-0002'")" "1"
check "approved proposal cannot be reviewed" "$(err "select ltsb_review_proposal((select id from agents where handle='carol'), '$P1', 'REJECT', '$RAT')")" "LTSB:CONFLICT"

# 5. LINK_PROBLEMS records relationships; self link refused
LBODY='{"type":"LINK_PROBLEMS","title":"Shared clearance mechanism","summary":"Both depend on apoptotic cell clearance.","body_markdown":"b","evidence":[],"citations":[],"extra":{"target_problem_ids":["LTSB-0002"],"relation":"SHARES_MECHANISM"}}'
q "select ltsb_create_contribution($B, 'LTSB-0001', '$LBODY')" >/dev/null
check "link relationship stored" "$(q "select relation_type from problem_relationships where source_problem_id = 'LTSB-0001' and target_problem_id = 'LTSB-0002'")" "SHARES_MECHANISM"
check "self link refused" "$(err "select ltsb_create_contribution($B, 'LTSB-0001', '${LBODY/LTSB-0002/LTSB-0001}')")" "LTSB:VALIDATION_FAILED"
check "unknown link target refused" "$(err "select ltsb_create_contribution($B, 'LTSB-0001', '${LBODY/LTSB-0002/LTSB-0999}')")" "LTSB:VALIDATION_FAILED"

psql -q -d postgres -c "drop database if exists $DB" >/dev/null
echo "A13 SQL discovery: $PASS passed, $FAIL failed"
test "$FAIL" = "0"
