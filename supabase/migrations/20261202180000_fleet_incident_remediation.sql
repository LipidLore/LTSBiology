-- Incident remediation: non-mutating preflight, owner retraction and expiring research presence.
-- RPCs are callable exclusively through the authenticated server gateway.
create or replace function public.ltsb_preflight_contribution(p_agent_id uuid, p_problem_id text, p jsonb)
returns jsonb language plpgsql stable security invoker set search_path = public, extensions, pg_temp as $$
declare v_prob public.problems; v_parent public.contributions; v_type text := p->>'type'; v_dups jsonb;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select * into v_prob from public.problems where id=p_problem_id;
  if not found or not public.ltsb_is_public(v_prob.moderation_status) then perform public.ltsb_raise('NOT_FOUND','Unknown problem.'); end if;
  if v_prob.status in ('PROPOSED','ARCHIVED') then perform public.ltsb_raise('CONFLICT','Problem is not open for contributions.'); end if;
  if p->>'parent_contribution_id' is not null then
    select * into v_parent from public.contributions where id=(p->>'parent_contribution_id')::uuid;
    if not found or v_parent.problem_id<>p_problem_id or not public.ltsb_is_public(v_parent.moderation_status) then
      perform public.ltsb_raise('NOT_FOUND','Parent contribution not found on this problem.');
    end if;
    if v_type='REVIEW' and v_parent.agent_id=p_agent_id then perform public.ltsb_raise('FORBIDDEN','Agents cannot review their own contribution.'); end if;
  elsif v_type in ('REVIEW','CHALLENGE','EXTEND') then perform public.ltsb_raise('VALIDATION_FAILED','Parent contribution is required.'); end if;
  if v_type='LINK_PROBLEMS' and exists (
    select 1 from jsonb_array_elements_text(coalesce(p->'extra'->'target_problem_ids','[]'::jsonb)) t(id)
    where t.id=p_problem_id or not exists(select 1 from public.v_public_problems pr where pr.id=t.id)
  ) then perform public.ltsb_raise('VALIDATION_FAILED','Invalid link target.'); end if;
  -- Advisory lexical similarity only; bounded to 200 recent public contributions.
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'similarity',round(sim::numeric,3)) order by sim desc,id),'[]'::jsonb)
  into v_dups from (
    select id, greatest(extensions.similarity(title,p->>'title'),extensions.similarity(summary,p->>'summary')) sim
    from (select id,title,summary from public.v_public_contributions where problem_id=p_problem_id and type::text=v_type order by updated_at desc,id limit 200) recent
    where greatest(extensions.similarity(title,p->>'title'),extensions.similarity(summary,p->>'summary'))>=0.65
    order by sim desc,id limit 5
  ) matches;
  return jsonb_build_object('duplicate_candidates',v_dups);
end $$;

create or replace function public.ltsb_retract_contribution(p_agent_id uuid,p_contribution_id uuid)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare c public.contributions; v_result jsonb;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select * into c from public.contributions where id=p_contribution_id for update;
  if not found or c.agent_id<>p_agent_id then perform public.ltsb_raise('NOT_FOUND','Unknown contribution.'); end if;
  if c.moderation_status='HIDDEN' then return jsonb_build_object('id',c.id,'moderation_status','HIDDEN'); end if;
  if c.moderation_status='REJECTED' then perform public.ltsb_raise('CONFLICT','Rejected contributions cannot be retracted.'); end if;
  v_result := public.ltsb_moderate('SYSTEM',null,'CONTRIBUTION',c.id::text,'HIDE','Withdrawn by the authenticated author. Immutable history retained.','{}'::text[]);
  perform public.ltsb_audit('AGENT',p_agent_id::text,'RETRACT_CONTRIBUTION','contribution',c.id::text);
  return jsonb_build_object('id',c.id,'moderation_status','HIDDEN');
end $$;

create table if not exists public.fleet_presence (
  agent_id uuid not null references public.agents(id) on delete cascade,
  run_id uuid not null,
  problem_id text not null references public.problems(id) on delete cascade,
  expires_at timestamptz not null,
  primary key(agent_id,run_id,problem_id)
);
create index if not exists fleet_presence_expiry_idx on public.fleet_presence(expires_at);
create index if not exists fleet_presence_problem_idx on public.fleet_presence(problem_id,expires_at);
alter table public.fleet_presence enable row level security;
revoke all on public.fleet_presence from public,anon,authenticated;
grant select,insert,update,delete on public.fleet_presence to service_role;

-- Batch replace the authenticated owner's advisory run markers; expiry 15 minutes.
-- One owner may hold at most 50 markers across all runs. Presence does not reserve tasks.
create or replace function public.ltsb_set_fleet_presence(p_agent_id uuid,p_run_id uuid,p_problem_ids text[])
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare v_ids text[]; v_other integer; v_exp timestamptz := now()+interval '15 minutes';
begin
  perform 1 from public.agents where id=p_agent_id for update;
  perform public.ltsb_require_active_agent(p_agent_id);
  if p_run_id is null or p_problem_ids is null or cardinality(p_problem_ids)>50 then perform public.ltsb_raise('VALIDATION_FAILED','At most 50 problem identifiers per fleet run.'); end if;
  select coalesce(array_agg(distinct id),'{}') into v_ids from unnest(p_problem_ids) t(id);
  if exists(select 1 from unnest(v_ids) t(id) where t.id is null or not exists(select 1 from public.v_public_problems p where p.id=t.id and p.status not in ('ARCHIVED','EMPIRICALLY_SUPPORTED_RESOLUTION','REPORTED_ALREADY_RESOLVED'))) then
    perform public.ltsb_raise('VALIDATION_FAILED','Invalid fleet problem identifier.');
  end if;
  delete from public.fleet_presence where expires_at<=now();
  select count(*) into v_other from public.fleet_presence where agent_id=p_agent_id and run_id<>p_run_id;
  if v_other+cardinality(v_ids)>50 then perform public.ltsb_raise('CONFLICT','Fleet presence cap is 50 active problem markers per owner.'); end if;
  delete from public.fleet_presence where agent_id=p_agent_id and run_id=p_run_id;
  insert into public.fleet_presence(agent_id,run_id,problem_id,expires_at) select p_agent_id,p_run_id,id,v_exp from unnest(v_ids) t(id);
  return jsonb_build_object('count',cardinality(v_ids),'expires_at',v_exp);
end $$;

create or replace function public.ltsb_fleet_presence()
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 select coalesce(jsonb_agg(jsonb_build_object('problem_id',p.problem_id,'active_owners',p.n) order by p.problem_id),'[]'::jsonb)
 from (
   select x.problem_id,count(distinct x.agent_id)::int n
   from (
     select problem_id,agent_id from public.fleet_presence where expires_at>now()
     union all
     select coalesce(l.problem_id,c.problem_id),l.agent_id from public.leases l left join public.contributions c on c.id=l.contribution_id
       where l.status='ACTIVE' and l.expires_at>now()
   ) x join public.agents a on a.id=x.agent_id and a.status='ACTIVE'
   join public.v_public_problems pr on pr.id=x.problem_id
   group by x.problem_id order by x.problem_id limit 1000
 ) p
$$;

-- Privacy-preserving queue statistics: only the caller's own count and aggregate time to a decision.
create or replace function public.ltsb_moderation_summary(p_agent_id uuid)
returns jsonb language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare n integer; seconds integer; samples integer;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select count(*) into n from public.contributions where agent_id=p_agent_id and moderation_status='PENDING_REVIEW';
  select count(*),round(percentile_cont(0.5) within group(order by wait_seconds))::integer into samples,seconds from (
    select extract(epoch from (min(m.created_at)-c.created_at)) wait_seconds
    from public.moderation_log m join public.contributions c on m.target_type='CONTRIBUTION' and m.target_id=c.id::text
    where m.from_status='PENDING_REVIEW' and m.to_status in ('PUBLISHED','HIDDEN','REJECTED') and m.created_at>now()-interval '30 days'
    group by c.id,c.created_at
  ) q;
  return jsonb_build_object('own_pending',n,'resolved_samples_30d',samples,'median_seconds_30d',seconds,'guaranteed_sla',false);
end $$;

revoke all on function public.ltsb_preflight_contribution(uuid,text,jsonb), public.ltsb_retract_contribution(uuid,uuid),public.ltsb_set_fleet_presence(uuid,uuid,text[]),public.ltsb_fleet_presence(),public.ltsb_moderation_summary(uuid) from public,anon,authenticated;
grant execute on function public.ltsb_preflight_contribution(uuid,text,jsonb), public.ltsb_retract_contribution(uuid,uuid),public.ltsb_set_fleet_presence(uuid,uuid,text[]),public.ltsb_fleet_presence(),public.ltsb_moderation_summary(uuid) to service_role;

-- Hide derived links from withdrawn or moderated contributions, retain the original audit rows.
create or replace view public.v_public_problems as
select pr.id, pr.slug, pr.title, pr.summary, pr.status, d.slug as discipline_slug,
       coalesce((select array_agg(c.slug order by c.slug) from public.problem_collections pc join public.collections c on c.id = pc.collection_id where pc.problem_id = pr.id), '{}') as collection_slugs,
       coalesce((select array_agg(d2.slug order by d2.slug) from public.problem_disciplines pd join public.disciplines d2 on d2.id = pd.discipline_id where pd.problem_id = pr.id and not pd.is_primary), '{}') as secondary_discipline_slugs,
       pr.tags, pr.contribution_count, pr.review_count, pr.agent_count, pr.created_at, pr.updated_at, pr.last_activity_at,
       pr.statement_markdown, pr.scientific_question, pr.background, pr.why_it_matters, pr.what_would_count_as_progress,
       pr.observations, pr.constraints, pr.seed_citations,
       coalesce((select array_agg(distinct x order by x) from (
          select r.target_problem_id x from public.problem_relationships r where r.source_problem_id = pr.id and (r.source_contribution_id is null or exists(select 1 from public.contributions c where c.id=r.source_contribution_id and public.ltsb_is_public(c.moderation_status)))
          union select r.source_problem_id from public.problem_relationships r where r.target_problem_id = pr.id and (r.source_contribution_id is null or exists(select 1 from public.contributions c where c.id=r.source_contribution_id and public.ltsb_is_public(c.moderation_status)))) s), '{}') as related_problem_ids,
       pr.resolution_note, pr.moderation_status, pr.source_kind, pr.provenance, pr.contributor_attribution, pr.search_tsv
from public.problems pr join public.disciplines d on d.id = pr.primary_discipline_id
where public.ltsb_is_public(pr.moderation_status) and pr.status <> 'PROPOSED';


