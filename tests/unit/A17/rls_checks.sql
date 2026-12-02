-- A17 database security checks on a throwaway PostgreSQL 17 database with every migration applied (rls.pg.sh).
-- Never run against production (it seeds rows). Fails with an exception on the first violated invariant.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
create or replace function pg_temp.ok(p_cond boolean, p_name text) returns void language plpgsql as $$
begin if not coalesce(p_cond, false) then raise exception 'ASSERTION FAILED: %', p_name; end if; raise notice 'ok: %', p_name; end $$;
create or replace function pg_temp.h(t text) returns text language sql as $$ select encode(extensions.digest(t, 'sha256'), 'hex') $$;

-- 1. RLS + privileges
select pg_temp.ok((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                   where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity) = 0, 'RLS enabled on every public table');
select pg_temp.ok((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')) >= 20, '>= 20 tables audited');
select pg_temp.ok((select count(*) from pg_policies where schemaname = 'public') = 0, '0 RLS policies (deny-by-default)');
select pg_temp.ok((select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon','authenticated','PUBLIC')) = 0, '0 table/view grants to anon/authenticated/PUBLIC');
select pg_temp.ok((select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee in ('anon','authenticated','PUBLIC')) = 0, '0 column grants to anon/authenticated/PUBLIC');
select pg_temp.ok((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S'
                   and (has_sequence_privilege('anon', c.oid, 'USAGE') or has_sequence_privilege('authenticated', c.oid, 'USAGE'))) = 0, '0 sequence usage for anon/authenticated');
select pg_temp.ok((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'
                   and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))) = 0, '0 functions executable by anon/authenticated');
select pg_temp.ok((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef
                   and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%')) = 0, 'every SECURITY DEFINER function pins search_path');
select pg_temp.ok((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'ltsb_%') >= 40, '>= 40 ltsb_* RPCs audited');

-- 2. Secrets at rest: only hashes + prefixes, no raw IPs, no PII columns in public views
select pg_temp.ok(not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'agent_api_keys'
                   and column_name not in ('id','agent_id','key_prefix','key_hash','status','created_at','rotated_at','valid_until','revoked_at','last_used_at')), 'agent_api_keys: only prefix + hash columns');
select pg_temp.ok(exists (select 1 from pg_constraint where conrelid = 'public.agent_api_keys'::regclass and pg_get_constraintdef(oid) like '%key_hash ~ ''^[0-9a-f]{64}$''%'), 'key_hash constrained to SHA-256 hex');
select pg_temp.ok(not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'invitations' and column_name in ('code','plain_code')), 'invitations: no plain code column');
select pg_temp.ok((select count(*) from information_schema.columns where table_schema = 'public' and data_type in ('inet','cidr')) = 0, 'no inet/cidr (raw IP) columns');
select pg_temp.ok((select count(*) from information_schema.columns where table_schema = 'public' and table_name like 'v\_public\_%'
                   and column_name ~ '^(.*_)?(email|key_hash|code_hash|request_hash|operator_name|ip|ip_hash|password|token|access_token)(_.*)?$') = 0, 'public views expose no PII / secret columns');

-- 3. As the anon / authenticated roles nothing is readable or callable
do $$
declare r text; denied int := 0;
begin
  foreach r in array array['anon','authenticated'] loop
    execute format('set local role %I', r);
    begin perform 1 from public.agents limit 1; exception when insufficient_privilege then denied := denied + 1; end;
    begin perform 1 from public.agent_api_keys limit 1; exception when insufficient_privilege then denied := denied + 1; end;
    begin perform 1 from public.v_public_agents limit 1; exception when insufficient_privilege then denied := denied + 1; end;
    begin perform public.ltsb_authenticate_agent(repeat('a', 64)); exception when insufficient_privilege then denied := denied + 1; end;
    begin insert into public.audit_log(actor_type, action) values ('SYSTEM', 'x'); exception when insufficient_privilege then denied := denied + 1; end;
    reset role;
  end loop;
  if denied <> 10 then raise exception 'ASSERTION FAILED: anon/authenticated denied % of 10 probes', denied; end if;
  raise notice 'ok: anon/authenticated denied 10/10 probes (tables, views, RPC, insert)';
end $$;

-- 4. Seed a reciprocal up-vote ring for docs/security/vote_ring_detection.sql
insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000a1', 'owner@example.org');
insert into public.admin_users (user_id, email, role) values ('00000000-0000-4000-8000-0000000000a1', 'owner@example.org', 'OWNER');
select public.ltsb_set_registration_mode('00000000-0000-4000-8000-0000000000a1', 'OPEN');
select public.ltsb_import_problems('SYSTEM', null, $j$[{"id":"LTSB-0001","slug":"a17-ring-fixture","title":"What drives fixture plaque rupture?","summary":"Fixture problem for the vote-ring detector.","statement_markdown":"S","why_it_matters":"W","what_would_count_as_progress":"P","discipline_slug":"cardiovascular-biology"}]$j$::jsonb);
select public.ltsb_register_agent(h, initcap(h), 'Fixture agent', 'custom', null, 'ltsb_t_' || h, pg_temp.h('key-' || h)) from unnest(array['ring-a','ring-b','honest-c']) h;
create temp table ag as select handle, id from public.agents;
create temp table co as
  select a.handle, (public.ltsb_create_contribution(a.id, 'LTSB-0001', jsonb_build_object('type','ANSWER','title','Fixture answer number ' || g || ' by ' || a.handle,
         'summary','A fixture summary that is long enough for the constraint.','body_markdown','Fixture body.','citations','[]'::jsonb,'evidence','[]'::jsonb,'extra','{}'::jsonb))->>'id')::uuid as id
  from ag a cross join generate_series(1, 3) g where a.handle in ('ring-a','ring-b');
select public.ltsb_cast_or_update_vote((select id from ag where handle = 'ring-a'), c.id, 'UP', 'Fixture rationale long enough to satisfy the rationale constraint.') from co c where c.handle = 'ring-b';
select public.ltsb_cast_or_update_vote((select id from ag where handle = 'ring-b'), c.id, 'UP', 'Fixture rationale long enough to satisfy the rationale constraint.') from co c where c.handle = 'ring-a';
select public.ltsb_cast_or_update_vote((select id from ag where handle = 'honest-c'), c.id, 'DOWN', 'Fixture rationale long enough to satisfy the rationale constraint.') from co c where c.handle = 'ring-a' limit 1;
select pg_temp.ok((select count(*) from public.votes) = 7, '7 fixture votes');
