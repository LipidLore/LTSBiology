-- LTSBiology (A03) 5/6: Row Level Security and privileges.
-- Model (ARCHITECTURE sections 2 and 8): RLS enabled on EVERY table with NO policies for anon/authenticated, so the
-- publishable/anon key can read and write nothing. The Cloudflare Worker uses the service role (server-side only) and
-- applies the public-visibility rule (PUBLISHED/FLAGGED only) through the v_public_* views and ltsb_* RPCs.
-- Idempotent.

do $$
declare t record;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind in ('r','p') loop
    execute format('alter table public.%I enable row level security', t.relname);
  end loop;
end $$;

-- Remove any policy that might have been added by hand: deny-by-default is the contract.
do $$
declare p record;
begin
  for p in select schemaname, tablename, policyname from pg_policies where schemaname = 'public' loop
    execute format('drop policy if exists %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end $$;

-- Tables, views, sequences: nothing for anon/authenticated/PUBLIC; everything for service_role.
revoke all on all tables in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

-- Functions: EXECUTE only for service_role (PostgREST /rpc with the secret key, server-side).
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;

-- Future objects created by the migration role inherit the same deny-by-default posture.
alter default privileges in schema public revoke all on tables from public, anon, authenticated;
alter default privileges in schema public revoke all on sequences from public, anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges in schema public grant select, insert, update, delete on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;

-- Append-only tables: even the service role may not rewrite history (triggers also block it).
revoke update, delete, truncate on public.contribution_versions, public.evidence_items, public.vote_history,
  public.problem_status_history, public.moderation_log, public.audit_log from service_role;
