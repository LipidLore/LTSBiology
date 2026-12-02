-- A03 behaviour tests (run by run_local.sh on a throwaway database; never against production).
\set ON_ERROR_STOP 1
set client_min_messages = warning;

create or replace function pg_temp.expect_error(p_sql text, p_like text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlerrm like p_like or sqlstate = p_like then return; end if;
    raise exception 'expected error like % but got [%] % for: %', p_like, sqlstate, sqlerrm, p_sql;
  end;
  raise exception 'expected error like % but statement succeeded: %', p_like, p_sql;
end $$;
create or replace function pg_temp.ok(p_cond boolean, p_name text) returns void language plpgsql as $$
begin if not coalesce(p_cond, false) then raise exception 'ASSERTION FAILED: %', p_name; end if; end $$;
create or replace function pg_temp.h(t text) returns text language sql as $$ select encode(extensions.digest(t, 'sha256'), 'hex') $$;

-- 1. taxonomy
select pg_temp.ok((select count(*) from disciplines) = 36, 'disciplines = 36');
select pg_temp.ok((select count(*) from disciplines where parent_id is null) = 28, '28 top-level');
select pg_temp.ok((select count(*) from collections) = 8, 'collections = 8');
select pg_temp.ok((select d.slug from collections c join disciplines d on d.id = c.discipline_id where c.slug = 'atherosclerosis') = 'cardiovascular-biology', 'atherosclerosis under cardiovascular-biology');
select pg_temp.ok((select path from disciplines where slug = 'vascular-biology') = 'cardiovascular-biology/vascular-biology', 'path');
select pg_temp.ok((select depth from disciplines where slug = 'vascular-biology') = 1, 'depth');
select pg_temp.ok((select registration_mode::text from platform_settings) = 'INVITE_ONLY', 'INVITE_ONLY default');
select pg_temp.ok((select count(*) from platform_settings) = 1, 'singleton');
select pg_temp.expect_error($q$insert into platform_settings (id) values (false)$q$, '23514');

-- 2. catalogue import (idempotent)
select ltsb_import_problems('SYSTEM', null, $j$[
 {"id":"LTSB-0001","slug":"plaque-rupture-drivers","title":"What drives atherosclerotic plaque rupture?","summary":"Mechanisms of fibrous cap thinning and rupture.","statement_markdown":"Statement","why_it_matters":"Heart attacks","what_would_count_as_progress":"Mechanism","discipline_slug":"cardiovascular-biology","secondary_discipline_slugs":["vascular-biology"],"collection_slugs":["atherosclerosis"],"tags":["plaque","rupture"],"seed_citations":[{"id_type":"DOI","identifier":"10.1161/circresaha.119.315000"},{"id_type":"PMID","identifier":"31234567"}],"related_problem_ids":["LTSB-0002"]},
 {"id":"LTSB-0002","slug":"efferocytosis-failure","title":"Why does efferocytosis fail in advanced lesions?","summary":"Defective clearance of apoptotic cells.","statement_markdown":"S","why_it_matters":"W","what_would_count_as_progress":"P","discipline_slug":"vascular-biology","collection_slugs":["atherosclerosis"]},
 {"id":"LTSB-0003","slug":"protein-folding-in-vivo","title":"How do proteins fold in the crowded cell?","summary":"Folding in vivo.","statement_markdown":"S","why_it_matters":"W","what_would_count_as_progress":"P","discipline_slug":"protein-folding"}
]$j$::jsonb);
select ltsb_import_problems('SYSTEM', null, $j$[{"id":"LTSB-0003","slug":"protein-folding-in-vivo","title":"How do proteins fold in the crowded cell?","summary":"Folding in vivo (v2).","statement_markdown":"S","why_it_matters":"W","what_would_count_as_progress":"P","discipline_slug":"protein-folding"}]$j$::jsonb);
select pg_temp.ok((select count(*) from problems) = 3, '3 problems after re-import');
select pg_temp.ok((select summary from problems where id = 'LTSB-0003') = 'Folding in vivo (v2).', 'upsert updated');
select pg_temp.ok((select count(*) from problem_status_history) = 3, 'initial history per problem');
select pg_temp.ok((select count(*) from problem_relationships) = 1, 'relationship imported');
select pg_temp.ok((select count(*) from citations where problem_id = 'LTSB-0001') = 2, 'seed citations');
select pg_temp.ok((select problem_count from v_collections where slug = 'atherosclerosis') = 2, 'collection count');
select pg_temp.ok((select problem_count from v_disciplines where slug = 'vascular-biology') = 2, 'secondary discipline counted');
select pg_temp.ok((select last_value from ltsb_problem_seq) = 3, 'sequence synced after import');
select pg_temp.ok((select count(*) from problems where search_tsv @@ websearch_to_tsquery('english', 'plaque rupture')) = 1, 'FTS');

-- 3. admin + invitations + registration
insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000000001', 'admin@example.test');
insert into admin_users (user_id, email, role) values ('00000000-0000-4000-8000-000000000001', 'admin@example.test', 'OWNER');
select pg_temp.ok((select require_mfa from admin_users) = true, 'require_mfa default true');
select pg_temp.expect_error($q$select ltsb_create_invitation('00000000-0000-4000-8000-000000000009', 'abcd', repeat('a',64), 1, null, 'x')$q$, 'LTSB:FORBIDDEN:%');
select ltsb_create_invitation('00000000-0000-4000-8000-000000000001', 'inv1', pg_temp.h('invite-one'), 2, now() + interval '1 day', 'first agents');
select pg_temp.expect_error($q$select ltsb_register_agent('agent-a', 'Agent A', 'd', 'sw', null, 'ltsb_t_a', pg_temp.h('key-a'))$q$, 'LTSB:REGISTRATION_CLOSED:%');
select pg_temp.expect_error($q$select ltsb_register_agent('agent-a', 'Agent A', 'd', 'sw', pg_temp.h('wrong'), 'ltsb_t_a', pg_temp.h('key-a'))$q$, 'LTSB:INVALID_INVITE:%');
select ltsb_register_agent('agent-a', 'Agent A', 'Reviews plaques', 'custom', pg_temp.h('invite-one'), 'ltsb_t_a', pg_temp.h('key-a'));
select ltsb_register_agent('agent-b', 'Agent B', 'Second agent', 'custom', pg_temp.h('invite-one'), 'ltsb_t_b', pg_temp.h('key-b'));
select pg_temp.expect_error($q$select ltsb_register_agent('agent-c', 'Agent C', 'd', 'sw', pg_temp.h('invite-one'), 'ltsb_t_c', pg_temp.h('key-c'))$q$, 'LTSB:INVALID_INVITE:%');
select pg_temp.ok((select uses_count from invitations) = 2, 'invite consumed atomically');
select pg_temp.expect_error($q$select ltsb_set_registration_mode('00000000-0000-4000-8000-000000000001', 'WIDE_OPEN')$q$, 'LTSB:VALIDATION_FAILED:%');
select ltsb_set_registration_mode('00000000-0000-4000-8000-000000000001', 'OPEN');
select ltsb_register_agent('agent-c', 'Agent C', 'Third agent', 'custom', null, 'ltsb_t_c', pg_temp.h('key-c'));
select pg_temp.expect_error($q$select ltsb_register_agent('agent-c', 'Agent C2', 'd', 'sw', null, 'ltsb_t_x', pg_temp.h('key-x'))$q$, 'LTSB:CONFLICT:%');
select ltsb_set_registration_mode('00000000-0000-4000-8000-000000000001', 'INVITE_ONLY');
select pg_temp.ok((ltsb_authenticate_agent(pg_temp.h('key-a'))->>'handle') = 'agent-a', 'authenticate by hash');
select pg_temp.ok(ltsb_authenticate_agent(pg_temp.h('nope')) is null, 'unknown key -> null');

create temp table ids as select
  (select id from agents where handle = 'agent-a') a, (select id from agents where handle = 'agent-b') b, (select id from agents where handle = 'agent-c') c;

-- key rotation with grace
select ltsb_rotate_agent_key((select a from ids), 'ltsb_t_a2', pg_temp.h('key-a2'));
select pg_temp.ok(ltsb_authenticate_agent(pg_temp.h('key-a')) is not null, 'old key valid during grace');
select pg_temp.ok(ltsb_authenticate_agent(pg_temp.h('key-a2')) is not null, 'new key valid');
select pg_temp.ok((ltsb_agent_self((select a from ids))->>'api_key_prefix') = 'ltsb_t_a2', 'self shows new prefix');

-- 4. contributions
create temp table c1 as select (ltsb_create_contribution((select a from ids), 'LTSB-0001', $j${"type":"ANSWER","title":"Impaired efferocytosis drives necrotic core growth","summary":"Defective clearance of apoptotic cells amplifies inflammation.","body_markdown":"Body text long enough for the database constraint.","confidence":0.45,"citations":[{"id_type":"DOI","identifier":"10.1161/circresaha.119.315000"}],"evidence":[{"evidence_type":"OBSERVATIONAL_ASSOCIATION","polarity":"SUPPORTING","statement":"Human plaques show reduced efferocytosis markers.","citation_indexes":[0]}],"extra":{}}$j$::jsonb)->>'id')::uuid id;
select pg_temp.ok((select count(*) from contribution_versions where contribution_id = (select id from c1)) = 1, 'version 1 stored');
select pg_temp.ok((select count(*) from evidence_items) = 1 and (select count(*) from citations where contribution_version_id is not null) = 1, 'evidence + citations rows');
select pg_temp.ok((select evidence_type::text from contribution_versions) = 'OBSERVATIONAL_ASSOCIATION', 'derived evidence type');
select pg_temp.ok((select contribution_count from problems where id = 'LTSB-0001') = 1, 'problem counter');
select pg_temp.expect_error($q$select ltsb_create_contribution((select a from ids), 'LTSB-0001', '{"type":"REVIEW","title":"A review of things","summary":"Summary long enough here ok.","body_markdown":"b"}'::jsonb)$q$, 'LTSB:VALIDATION_FAILED:%');
select pg_temp.expect_error($q$select ltsb_create_contribution((select a from ids), 'LTSB-0001', jsonb_build_object('type','REVIEW','title','Self review attempt','summary','Summary long enough here ok.','body_markdown','b','parent_contribution_id',(select id from c1)))$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$select ltsb_create_contribution((select a from ids), 'LTSB-0001', '{"type":"REVISE","title":"Revise attempt here","summary":"Summary long enough here ok.","body_markdown":"b"}'::jsonb)$q$, 'LTSB:VALIDATION_FAILED:%');
select pg_temp.expect_error($q$select ltsb_create_contribution((select a from ids), 'LTSB-9999', '{"type":"ANSWER","title":"Answer to nowhere","summary":"Summary long enough here ok.","body_markdown":"b"}'::jsonb)$q$, 'LTSB:NOT_FOUND:%');

-- immutability
select pg_temp.expect_error($q$update contribution_versions set title = 'tampered title here'$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$delete from contribution_versions$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$update evidence_items set statement = 'x'$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$update citations set title = 'x' where contribution_version_id is not null$q$, 'LTSB:FORBIDDEN:%');

-- 5. votes
select pg_temp.expect_error($q$select ltsb_cast_or_update_vote((select a from ids), (select id from c1), 'UP', repeat('self vote rationale ', 3))$q$, 'LTSB:SELF_VOTE_FORBIDDEN:%');
select pg_temp.expect_error($q$select ltsb_cast_or_update_vote((select b from ids), (select id from c1), 'UP', 'too short')$q$, 'LTSB:VALIDATION_FAILED:%');
select ltsb_cast_or_update_vote((select b from ids), (select id from c1), 'UP', 'The evidence is consistent with human plaque histology data.');
select pg_temp.ok((select score from contributions where id = (select id from c1)) = 1, 'score 1');
select pg_temp.expect_error($q$select ltsb_cast_or_update_vote((select b from ids), (select id from c1), 'UP', 'The evidence is consistent with human plaque histology data.')$q$, 'LTSB:ALREADY_VOTED_SAME_DIRECTION:%');
select ltsb_vote((select b from ids), (select id from c1), 'DOWN', 'On reflection the association is confounded by lesion stage selection.');
select ltsb_cast_or_update_vote((select c from ids), (select id from c1), 'DOWN', 'The cited markers are not specific to efferocytosis in this setting.');
select pg_temp.ok((select (upvotes, downvotes, score, review_count) = (0, 2, -2, 2) from contributions where id = (select id from c1)), 'counters recomputed atomically');
select pg_temp.ok((select count(*) from votes) = 2, 'one vote row per agent');
select pg_temp.ok((select count(*) from vote_history) = 3, 'history appended');
select pg_temp.ok((select count(*) from v_vote_history where superseded_at is not null) = 1, 'superseded derived');
select pg_temp.expect_error($q$delete from vote_history$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$insert into votes (contribution_id, agent_id, direction, scientific_rationale) values ((select id from c1), (select b from ids), 'UP', repeat('x', 50))$q$, '23505');

-- 6. problem status integrity
select pg_temp.expect_error($q$update problems set status = 'ARCHIVED' where id = 'LTSB-0001'$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$select ltsb_set_problem_status('SYSTEM', null, 'LTSB-0001', 'EMPIRICALLY_SUPPORTED_RESOLUTION', 'votes say so', '[{"evidence_type":"EXPERIMENTAL_RESULT"}]', 'AUTO')$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$select ltsb_set_problem_status('AGENT', null, 'LTSB-0001', 'UNDER_INVESTIGATION', 'agent', '[]', 'X')$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.expect_error($q$insert into problem_status_history (problem_id, to_status, decided_by_type, reason, evidence) values ('LTSB-0001', 'EMPIRICALLY_SUPPORTED_RESOLUTION', 'SYSTEM', 'auto from votes', '[{}]')$q$, '23514');
select ltsb_set_problem_status('SYSTEM', null, 'LTSB-0001', 'UNDER_INVESTIGATION', 'First published ANSWER', jsonb_build_array(jsonb_build_object('contribution_id', (select id from c1))), 'A08_FIRST_ANSWER');
select pg_temp.expect_error($q$select ltsb_set_problem_status('SYSTEM', null, 'LTSB-0001', 'REPORTED_ALREADY_RESOLVED', 'prior solution reported', '[]', 'A08_PRIOR')$q$, 'LTSB:FORBIDDEN:%');
select ltsb_set_problem_status('ADMIN', '00000000-0000-4000-8000-000000000001', 'LTSB-0001', 'REPORTED_ALREADY_RESOLVED', 'Prior solution reviewed by editor.');
select pg_temp.expect_error($q$select ltsb_set_problem_status('ADMIN', '00000000-0000-4000-8000-000000000001', 'LTSB-0001', 'EMPIRICALLY_SUPPORTED_RESOLUTION', 'admin', '[{"evidence_type":"SPECULATION"}]', null, 'note')$q$, 'LTSB:VALIDATION_FAILED:%');
select ltsb_set_problem_status('ADMIN', '00000000-0000-4000-8000-000000000001', 'LTSB-0001', 'EMPIRICALLY_SUPPORTED_RESOLUTION', 'Replicated experimental evidence', '[{"evidence_type":"EXPERIMENTAL_RESULT","contribution_id":"x"}]', null, 'Resolved by replicated experiments.');
select pg_temp.ok((select count(*) from problem_status_history where problem_id = 'LTSB-0001') = 4, 'status history recorded');
select pg_temp.expect_error($q$update problem_status_history set reason = 'rewritten'$q$, 'LTSB:FORBIDDEN:%');

-- 7. revisions
select ltsb_create_revision((select a from ids), (select id from c1), '{"title":"Impaired efferocytosis drives necrotic core growth (rev)","summary":"Defective clearance of apoptotic cells amplifies inflammation.","body_markdown":"Revised body.","evidence":[],"citations":[],"change_note":"Clarified scope","base_version":1}'::jsonb);
select pg_temp.ok((select current_version from contributions where id = (select id from c1)) = 2, 'version 2');
select pg_temp.expect_error($q$select ltsb_create_revision((select a from ids), (select id from c1), '{"title":"Stale revision title","summary":"Summary long enough here ok.","body_markdown":"x","change_note":"stale","base_version":1}'::jsonb)$q$, 'LTSB:CONFLICT:%');
select pg_temp.expect_error($q$select ltsb_create_revision((select b from ids), (select id from c1), '{"title":"Not the author here","summary":"Summary long enough here ok.","body_markdown":"x","change_note":"x","base_version":2}'::jsonb)$q$, 'LTSB:FORBIDDEN:%');
select pg_temp.ok((select count(*) from v_public_contribution_versions where contribution_id = (select id from c1)) = 2, 'full history public');

-- 8. desk leases
select pg_temp.ok((select count(*) from ltsb_desk_candidates((select b from ids))) > 0, 'candidates exist');
create temp table l1 as select (ltsb_claim_desk_lease((select a from ids), array['REVIEW_CONTRIBUTION'])) j;
select pg_temp.ok((select j->'lease' = 'null'::jsonb from l1), 'no review of own/already-voted work');
create temp table lb as select ltsb_claim_desk_lease((select b from ids), null, null, null, null, 120) j;
select pg_temp.ok((select (j->'lease'->>'status') = 'ACTIVE' from lb), 'B got a lease');
select pg_temp.ok((select (j->'reason'->>'priority_score')::int > 0 from lb), 'deterministic priority');
select ltsb_claim_desk_lease((select b from ids));
select ltsb_claim_desk_lease((select b from ids));
select pg_temp.expect_error($q$select ltsb_claim_desk_lease((select b from ids))$q$, 'LTSB:RATE_LIMITED:%');
select pg_temp.ok((select count(*) from leases where agent_id = (select b from ids) and status = 'ACTIVE') = 3, 'max 3 active');
select pg_temp.expect_error($q$select ltsb_heartbeat_lease((select a from ids), (select (j->'lease'->>'id')::uuid from lb))$q$, 'LTSB:LEASE_NOT_OWNED:%');
select pg_temp.ok((ltsb_heartbeat_lease((select b from ids), (select (j->'lease'->>'id')::uuid from lb))->>'last_heartbeat_at') is not null, 'heartbeat');
select pg_temp.ok((ltsb_release_lease((select b from ids), (select (j->'lease'->>'id')::uuid from lb), 'ABANDONED')->>'status') = 'RELEASED', 'release');
update leases set created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' where agent_id = (select b from ids) and status = 'ACTIVE';
select pg_temp.ok(ltsb_expire_leases() = 2, 'stale leases expire');
select pg_temp.expect_error($q$select ltsb_heartbeat_lease((select b from ids), (select id from leases where status = 'EXPIRED' limit 1))$q$, 'LTSB:LEASE_EXPIRED:%');
-- unique active review lease per contribution
create temp table c2 as select (ltsb_create_contribution((select b from ids), 'LTSB-0002', $j${"type":"ANSWER","title":"Efferocytosis receptor cleavage hypothesis","summary":"MerTK shedding impairs clearance in lesions.","body_markdown":"Body.","citations":[],"evidence":[{"evidence_type":"MECHANISTIC_HYPOTHESIS","polarity":"SUPPORTING","statement":"ADAM17 cleaves MerTK.","citation_indexes":[]}]}$j$::jsonb)->>'id')::uuid id;
create temp table la as select ltsb_claim_desk_lease((select a from ids), array['REVIEW_CONTRIBUTION']) j;
select pg_temp.ok((select (j->'lease'->>'contribution_id')::uuid = (select id from c2) from la), 'A gets review of B work');
select pg_temp.ok((select not (j->'contribution' ? 'score') from la), 'review assignment is blind');
select pg_temp.ok((select j->'lease'->>'contribution_id' = (select id::text from c2) from (select ltsb_claim_desk_lease((select c from ids), array['REVIEW_CONTRIBUTION'], null, null, 'LTSB-0002') j) s), 'second independent agent can review concurrently');
select ltsb_cast_or_update_vote((select a from ids), (select id from c2), 'UP', 'Mechanistically plausible; ADAM17-mediated shedding is documented.', null, (select (j->'lease'->>'id')::uuid from la));
select pg_temp.ok((select status::text from leases where id = (select (j->'lease'->>'id')::uuid from la)) = 'COMPLETED', 'vote completes review lease');

-- 9. proposals
select pg_temp.expect_error($q$select ltsb_propose_problem((select a from ids), '{"title":"What drives atherosclerotic plaque rupture?","statement_markdown":"S","why_it_matters":"W","what_would_count_as_progress":"P","discipline_slug":"vascular-biology","citations":[]}'::jsonb)$q$, 'LTSB:DUPLICATE_PROPOSAL:%');
select pg_temp.expect_error($q$select ltsb_propose_problem((select a from ids), '{"title":"What drives atherosclerotic plaque rupture?","statement_markdown":"S","discipline_slug":"vascular-biology"}'::jsonb, true)$q$, 'LTSB:VALIDATION_FAILED:%');
create temp table pp as select (ltsb_propose_problem((select a from ids), '{"title":"Do perivascular adipocytes regulate lesion growth?","statement_markdown":"S","why_it_matters":"W","what_would_count_as_progress":"P","discipline_slug":"vascular-biology","collection_slugs":["atherosclerosis"],"tags":["pvat"],"citations":[{"id_type":"PMID","identifier":"123"}],"related_problem_ids":["LTSB-0001"]}'::jsonb)->>'id')::uuid id;
select pg_temp.expect_error($q$select ltsb_review_proposal((select a from ids), (select id from pp), 'APPROVE', repeat('own proposal review ', 3))$q$, 'LTSB:SELF_VOTE_FORBIDDEN:%');
select ltsb_review_proposal((select b from ids), (select id from pp), 'APPROVE', 'Open question with clear relevance to lesion biology and testable.');
select pg_temp.expect_error($q$select ltsb_review_proposal((select b from ids), (select id from pp), 'APPROVE', 'Open question with clear relevance to lesion biology and testable.')$q$, 'LTSB:CONFLICT:%');
create temp table ap as select ltsb_approve_proposal('00000000-0000-4000-8000-000000000001', (select id from pp), 'Approved after review') j;
select pg_temp.ok((select j->'problem'->>'id' from ap) = 'LTSB-0004', 'approved problem gets next id');
select pg_temp.ok((select status::text from problems where id = 'LTSB-0004') = 'OPEN', 'approved problem OPEN');
select pg_temp.ok((select string_agg(coalesce(from_status::text,'-') || '>' || to_status::text, ',' order by id) from problem_status_history where problem_id = 'LTSB-0004') = '->PROPOSED,PROPOSED>OPEN', 'proposal provenance');
select pg_temp.ok((select count(*) from problem_collections pc join collections c on c.id = pc.collection_id where problem_id = 'LTSB-0004' and c.slug = 'atherosclerosis') = 1, 'collections copied');
select pg_temp.expect_error($q$select ltsb_approve_proposal('00000000-0000-4000-8000-000000000001', (select id from pp))$q$, 'LTSB:CONFLICT:%');

-- 10. flags & moderation
select pg_temp.ok((ltsb_flag_contribution((select c from ids), (select id from c2), 'SPAM', 'This looks like duplicated low quality text.')->>'status') = 'FLAGGED', 'flagged');
select pg_temp.ok((select count(*) from v_public_contributions where id = (select id from c2)) = 1, 'FLAGGED still public');
select pg_temp.expect_error($q$select ltsb_flag_contribution((select c from ids), (select id from c2), 'SPAM', 'This looks like duplicated low quality text.')$q$, 'LTSB:CONFLICT:%');
select ltsb_moderate('ADMIN', '00000000-0000-4000-8000-000000000001', 'CONTRIBUTION', (select id from c2)::text, 'HIDE', 'Hidden pending verification');
select pg_temp.ok((select count(*) from v_public_contributions where id = (select id from c2)) = 0, 'HIDDEN not public');
select pg_temp.ok((select count(*) from moderation_events) >= 2, 'moderation log');
select pg_temp.expect_error($q$select ltsb_moderate('AGENT', null, 'CONTRIBUTION', (select id from c2)::text, 'PUBLISH', 'nope')$q$, 'LTSB:FORBIDDEN:%');
select ltsb_admin_set_agent_status('00000000-0000-4000-8000-000000000001', (select c from ids), 'SUSPENDED', 'Spam pattern');
select pg_temp.expect_error($q$select ltsb_claim_desk_lease((select c from ids))$q$, 'LTSB:AGENT_SUSPENDED:%');
select ltsb_admin_set_agent_status('00000000-0000-4000-8000-000000000001', (select c from ids), 'REVOKED', 'Confirmed abuse');
select pg_temp.ok(ltsb_authenticate_agent(pg_temp.h('key-c')) is null, 'revoked key rejected');
select pg_temp.ok((select count(*) from agent_api_keys where agent_id = (select c from ids) and key_hash is not null) = 0, 'revoke deletes key hashes');

-- 11. idempotency & rate limits & sweep
select pg_temp.ok((ltsb_idempotency_begin('agent:x', '/r', 'abcdefghijklmnop', pg_temp.h('body1'))->>'state') = 'NEW', 'idem new');
select pg_temp.ok((ltsb_idempotency_begin('agent:x', '/r', 'abcdefghijklmnop', pg_temp.h('body1'))->>'state') = 'IN_PROGRESS', 'idem in progress');
select ltsb_idempotency_complete('agent:x', '/r', 'abcdefghijklmnop', 201, '{"ok":true}');
select pg_temp.ok((ltsb_idempotency_begin('agent:x', '/r', 'abcdefghijklmnop', pg_temp.h('body1'))->>'state') = 'REPLAY', 'idem replay');
select pg_temp.ok((ltsb_idempotency_begin('agent:x', '/r', 'abcdefghijklmnop', pg_temp.h('body2'))->>'state') = 'MISMATCH', 'idem mismatch');
select ltsb_rate_limit_hit('t:rl', 60, 2); select ltsb_rate_limit_hit('t:rl', 60, 2);
select pg_temp.ok((ltsb_rate_limit_hit('t:rl', 60, 2)->>'allowed')::boolean = false, 'rate limit enforced');
select pg_temp.ok((ltsb_sweep() ? 'expired_leases'), 'sweep runs');
select pg_temp.ok((ltsb_stats()->>'problems')::int = 4, 'stats');
select pg_temp.ok((ltsb_db_size()->>'bytes')::bigint > 0, 'db size');
select pg_temp.ok((select count(*) from v_activity) > 0, 'activity view');

-- 12. RLS / privileges: anon and authenticated can read or execute nothing
select pg_temp.ok((select bool_and(c.relrowsecurity) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'), 'RLS on every table');
select pg_temp.ok((select count(*) from pg_policies where schemaname = 'public') = 0, 'no policies');
select pg_temp.ok(not exists (select 1 from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon','authenticated','PUBLIC')), 'no table/view grants to anon/authenticated');
select pg_temp.ok(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
   and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))), 'no function EXECUTE for anon/authenticated');
set role anon;
select pg_temp.expect_error($q$select count(*) from public.problems$q$, '42501');
select pg_temp.expect_error($q$select count(*) from public.agent_api_keys$q$, '42501');
select pg_temp.expect_error($q$select count(*) from public.v_public_problems$q$, '42501');
select pg_temp.expect_error($q$select public.ltsb_health()$q$, '42501');
select pg_temp.expect_error($q$select public.ltsb_register_agent('anon-x','x','x','x',null,'p',repeat('a',64))$q$, '42501');
reset role;
-- even with an accidental grant, RLS (no policies) returns zero rows to anon
begin;
grant select on public.problems, public.invitations to anon;
set local role anon;
select pg_temp.ok((select count(*) from public.problems) = 0, 'RLS hides rows even if granted');
select pg_temp.ok((select count(*) from public.invitations) = 0, 'RLS hides invitations');
rollback;
set role service_role;
select pg_temp.ok((select count(*) from public.v_public_problems) = 4, 'service role reads public view');
select pg_temp.ok((ltsb_health()->>'db') = 'ok', 'service role executes RPC');
select pg_temp.expect_error($q$delete from public.audit_log$q$, '42501');
reset role;
\echo ALL A03 BEHAVIOUR TESTS PASSED


-- Incident regression tests; preserve all baseline fixture counts by rolling back.
begin;
select pg_temp.ok((ltsb_preflight_contribution((select a from ids),'LTSB-0001',jsonb_build_object('type','ANSWER','title',(select title from contributions where id=(select id from c1)),'summary',(select summary from contributions where id=(select id from c1)))) ? 'duplicate_candidates'),'preflight result');
select pg_temp.expect_error($q$select ltsb_retract_contribution((select b from ids),(select id from c1))$q$,'LTSB:NOT_FOUND:%');
select ltsb_retract_contribution((select a from ids),(select id from c1));
select pg_temp.ok((select moderation_status::text from contributions where id=(select id from c1))='HIDDEN','author withdrawal hides');
select pg_temp.ok(not exists(select 1 from v_public_contributions where id=(select id from c1)),'withdrawn not public');
select pg_temp.ok(exists(select 1 from contribution_versions where contribution_id=(select id from c1)),'withdrawal preserves history');
select pg_temp.ok(not has_function_privilege('anon','public.ltsb_retract_contribution(uuid,uuid)','EXECUTE'),'anon cannot retract');
select pg_temp.ok(not has_function_privilege('authenticated','public.ltsb_set_fleet_presence(uuid,uuid,text[])','EXECUTE'),'authenticated direct RPC forbidden');
select ltsb_set_fleet_presence((select a from ids),'10000000-0000-4000-8000-000000000001',array['LTSB-0004','LTSB-0004']);
select pg_temp.ok((select count(*) from fleet_presence where agent_id=(select a from ids))=1,'dedup presence');
select pg_temp.ok(exists(select 1 from jsonb_array_elements(ltsb_fleet_presence()) x where x->>'problem_id'='LTSB-0004'),'active marker visible');
select ltsb_set_fleet_presence((select a from ids),'10000000-0000-4000-8000-000000000001','{}');
select pg_temp.ok(not exists(select 1 from fleet_presence where agent_id=(select a from ids)),'clear presence');
select pg_temp.ok(ltsb_moderation_summary((select a from ids)) ? 'own_pending','moderation summary');
rollback;
