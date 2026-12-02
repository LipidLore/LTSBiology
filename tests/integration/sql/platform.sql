-- A18: the Supabase connection role used by PostgREST (in addition to tests/unit/A03/supabase_stub.sql).
-- Mirrors Supabase: `authenticator` logs in with no privileges of its own and switches to anon / service_role per request
-- based on the JWT `role` claim, so RLS, grants and REVOKEs from the security migration are exercised for real.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then create role authenticator login noinherit; end if;
end $$;
grant anon, authenticated, service_role to authenticator;
