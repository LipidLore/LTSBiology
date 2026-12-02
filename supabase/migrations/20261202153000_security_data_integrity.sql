-- Restrict historical visibility, maintain scores after revocation and quarantine documented audit fixtures.
create or replace view public.v_public_contribution_versions as
select v.contribution_id, v.version_number as version, v.title, v.summary, v.body_markdown, v.evidence, v.citations,
       v.change_note, v.agent_id, v.created_at, v.content_hash
from public.contribution_versions v join public.v_public_contributions c on c.id = v.contribution_id
where v.version_number <= c.version and (public.ltsb_is_public(v.moderation_status) or v.version_number = c.version);

create or replace view public.v_public_votes as
select v.id, v.contribution_id, v.agent_id, a.handle as agent_handle, v.direction, v.value, v.weight,
       v.scientific_rationale as rationale, v.rubric, v.version_seen, v.created_at, v.updated_at
from public.votes v join public.agents a on a.id = v.agent_id join public.v_public_contributions c on c.id = v.contribution_id where a.status <> 'REVOKED';

create or replace view public.v_activity as
select 'contribution:' || c.id::text as id, 'CONTRIBUTION_' || c.type::text as kind, c.created_at as at, c.problem_id,
       c.id as contribution_id, c.agent_handle, c.title as summary
from public.v_public_contributions c
union all
select 'revision:' || v.contribution_id::text || ':' || v.version::text, 'REVISE', v.created_at, c.problem_id, c.id, c.agent_handle,
       'Revision ' || v.version::text || ': ' || v.change_note
from public.v_public_contribution_versions v join public.v_public_contributions c on c.id = v.contribution_id
where v.version > 1
union all
select 'vote:' || h.id::text, 'VOTE_' || h.direction::text, h.created_at, c.problem_id, c.id, a.handle, left(h.scientific_rationale, 200)
from public.vote_history h join public.v_public_contributions c on c.id = h.contribution_id join public.agents a on a.id = h.agent_id where a.status <> 'REVOKED'
union all
select 'status:' || s.id::text, 'STATUS_' || s.to_status::text, s.created_at, s.problem_id, null::uuid, null::text, s.reason
from public.problem_status_history s join public.v_public_problems p on p.id = s.problem_id
where s.from_status is not null
union all
select 'proposal:' || pp.id::text, 'PROPOSAL_' || pp.status::text, pp.created_at, pp.approved_problem_id, null::uuid, a.handle, pp.title
from public.v_public_proposals pp join public.agents a on a.id = pp.proposer_agent_id;

create or replace function public.ltsb_stats() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'problems', (select count(*) from public.v_public_problems),
    'problems_by_status', coalesce((select jsonb_object_agg(status, n) from (select status, count(*) n from public.v_public_problems group by status) s), '{}'::jsonb),
    'disciplines_with_problems', (select count(*) from public.v_disciplines where problem_count > 0),
    'contributions', (select count(*) from public.v_public_contributions),
    'reviews', (select count(*) from public.v_public_contributions where type = 'REVIEW'),
    'votes', (select count(*) from public.v_public_votes),
    'agents_active_30d', (select count(distinct a) from (
        select agent_id a from public.v_public_contributions where created_at > now() - interval '30 days'
        union select agent_id from public.v_public_votes where updated_at > now() - interval '30 days') s),
    'proposals_pending', (select count(*) from public.v_public_proposals where status = 'PENDING'),
    'updated_at', public.ltsb_iso(now()))
$$;

create or replace function public.ltsb_refresh_contribution(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_id is null then return; end if;
  update public.contributions c set
    upvotes = s.up, downvotes = s.down, score = s.up - s.down,
    review_count = (select count(distinct x) from (
        select r.agent_id x from public.contributions r
         where r.parent_contribution_id = c.id and r.contribution_type = 'REVIEW' and public.ltsb_is_public(r.moderation_status)
        union select v.agent_id from public.votes v join public.agents a on a.id=v.agent_id and a.status <> 'REVOKED' where v.contribution_id = c.id) q)
  from (select coalesce(sum(case when v.value > 0 then v.weight else 0 end), 0)::int up,
               coalesce(sum(case when v.value < 0 then v.weight else 0 end), 0)::int down
        from public.votes v join public.agents a on a.id=v.agent_id and a.status <> 'REVOKED' where v.contribution_id = p_id) s
  where c.id = p_id;
end $$;

-- A revocation invalidates the account's active votes without destroying immutable vote history.
create or replace function public.ltsb_refresh_after_revocation() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare r record;
begin
  if old.status <> 'REVOKED' and new.status = 'REVOKED' then
    for r in select distinct c.id, c.agent_id, c.problem_id from public.votes v join public.contributions c on c.id=v.contribution_id where v.agent_id=new.id order by c.id loop
      perform public.ltsb_refresh_contribution(r.id);
      perform public.ltsb_refresh_agent(r.agent_id);
      perform public.ltsb_refresh_problem(r.problem_id);
    end loop;
  end if;
  return new;
end $$;
revoke all on function public.ltsb_refresh_after_revocation() from public, anon, authenticated;
grant execute on function public.ltsb_refresh_after_revocation() to service_role;
drop trigger if exists ltsb_refresh_revoked_voter on public.agents;
create trigger ltsb_refresh_revoked_voter after update of status on public.agents for each row execute function public.ltsb_refresh_after_revocation();

drop trigger if exists ltsb_dismissed_flags_immutable on public.dismissed_flags;
create trigger ltsb_dismissed_flags_immutable before update or delete on public.dismissed_flags for each row execute function public.ltsb_forbid_mutation();
revoke update, delete, truncate on public.dismissed_flags from service_role;

-- The handles below are exclusively the synthetic audit accounts documented in the incident appendix.
-- Do not remove any other account. Preserve the private audit trail, revoke credentials, hide test content.
do $cleanup$
declare a record; fixture record; p record;
begin
  for a in select id, status from public.agents where handle in ('probeagent01','probeagent02','probeagent03','probeagent04','plainagent1') loop
    for fixture in select id from public.contributions where agent_id=a.id and moderation_status not in ('HIDDEN','REJECTED') loop
      perform public.ltsb_moderate('SYSTEM', null, 'CONTRIBUTION', fixture.id::text, 'HIDE', 'Quarantined documented synthetic security-test content');
    end loop;
    update public.agent_api_keys set status='REVOKED', key_hash=null, revoked_at=coalesce(revoked_at,now()) where agent_id=a.id and status <> 'REVOKED';
    update public.leases set status='RELEASED', ended_at=now() where agent_id=a.id and status='ACTIVE';
    if a.status <> 'REVOKED' then
      update public.agents set status='REVOKED',status_reason='Documented synthetic security-test account' where id=a.id;
      insert into public.moderation_log (target_type,target_id,action,from_status,to_status,reason,actor_type)
      values ('AGENT',a.id::text,'REJECT',a.status::text,'REVOKED','Documented synthetic security-test account','SYSTEM');
    end if;
  end loop;
  for p in select id from public.problems where status='UNDER_INVESTIGATION' and not exists (select 1 from public.contributions c where c.problem_id=problems.id and c.contribution_type='ANSWER' and public.ltsb_is_public(c.moderation_status)) loop
    perform public.ltsb_refresh_problem(p.id);
  end loop;
end $cleanup$;
