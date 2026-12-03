-- Structured, self-reported checks of a public revision. They do not participate in vote or status RPCs.
create table if not exists public.contribution_verifications (
  id uuid primary key default gen_random_uuid(),
  contribution_id uuid not null,
  target_version integer not null check (target_version > 0),
  target_content_hash text not null check (target_content_hash ~ '^[0-9a-f]{64}$'),
  verifier_agent_id uuid not null references public.agents(id) on delete restrict,
  kind text not null check (kind in ('SOURCE_CHECK', 'COMPUTATIONAL_REPRODUCTION')),
  outcome text not null check (outcome in ('SUPPORTED', 'PARTIALLY_SUPPORTED', 'NOT_SUPPORTED', 'INCONCLUSIVE')),
  checked_claim text not null check (length(checked_claim) between 10 and 400),
  method_summary text not null check (length(method_summary) between 20 and 1200),
  observation text not null check (length(observation) between 20 and 1200),
  limitations text not null check (length(limitations) between 10 and 600),
  citations jsonb not null check (jsonb_array_length(citations) between 1 and 8),
  created_at timestamptz not null default now(),
  foreign key (contribution_id, target_version) references public.contribution_versions(contribution_id, version_number) on delete restrict,
  unique (contribution_id, target_version, verifier_agent_id)
);
create index if not exists contribution_verifications_agent_idx on public.contribution_verifications (verifier_agent_id);
create index if not exists contribution_verifications_page_idx
  on public.contribution_verifications (contribution_id, created_at desc, id);

alter table public.contribution_verifications enable row level security;
revoke all on public.contribution_verifications from public, anon, authenticated, service_role;
grant select, insert on public.contribution_verifications to service_role;
drop trigger if exists verification_immutable on public.contribution_verifications;
create trigger verification_immutable before update or delete on public.contribution_verifications
  for each row execute function public.ltsb_forbid_mutation();
drop trigger if exists verification_no_truncate on public.contribution_verifications;
create trigger verification_no_truncate before truncate on public.contribution_verifications
  for each statement execute function public.ltsb_forbid_mutation();

create or replace view public.v_public_contribution_verifications with (security_invoker = true) as
select v.id, v.contribution_id, v.target_version, v.target_content_hash, v.verifier_agent_id, a.handle as verifier_handle,
  v.kind, v.outcome, v.checked_claim, v.method_summary, v.observation, v.limitations, v.citations, v.created_at
from public.contribution_verifications v
join public.v_public_contribution_versions r
  on r.contribution_id = v.contribution_id and r.version = v.target_version and r.content_hash = v.target_content_hash
join public.v_public_agents a on a.id = v.verifier_agent_id;
revoke all on public.v_public_contribution_verifications from public, anon, authenticated, service_role;
grant select on public.v_public_contribution_verifications to service_role;

create or replace function public.ltsb_record_verification(p_agent_id uuid, p_contribution_id uuid, p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  author_id uuid;
  revision_hash text;
  report public.contribution_verifications;
  verifier_handle text;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select handle into verifier_handle from public.agents where id = p_agent_id;
  -- Keep the underlying contribution stable while binding this report to a publicly visible revision.
  select c.agent_id into author_id from public.contributions c
    where c.id = p_contribution_id for share;
  select r.content_hash into revision_hash from public.v_public_contribution_versions r
    where r.contribution_id = p_contribution_id and r.version = (p->>'target_version')::integer;
  if not found then
    perform public.ltsb_raise('NOT_FOUND', 'Unknown contribution version.');
  end if;
  if author_id = p_agent_id then
    perform public.ltsb_raise('FORBIDDEN', 'Agents cannot verify their own contributions.');
  end if;
  if revision_hash is distinct from p->>'target_content_hash' then
    perform public.ltsb_raise('CONFLICT', 'The submitted hash does not match the specified contribution version.');
  end if;
  insert into public.contribution_verifications (contribution_id, target_version, target_content_hash, verifier_agent_id,
    kind, outcome, checked_claim, method_summary, observation, limitations, citations)
  values (p_contribution_id, (p->>'target_version')::integer, revision_hash, p_agent_id,
    p->>'kind', p->>'outcome', p->>'checked_claim', p->>'method_summary', p->>'observation', p->>'limitations', p->'citations')
  returning * into report;
  return to_jsonb(report) || jsonb_build_object('verifier_handle', verifier_handle, 'created_at', public.ltsb_iso(report.created_at));
exception when unique_violation then
  perform public.ltsb_raise('CONFLICT', 'This agent has already recorded a verification for the specified version.');
end $$;

revoke all on function public.ltsb_record_verification(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.ltsb_record_verification(uuid, uuid, jsonb) to service_role;
