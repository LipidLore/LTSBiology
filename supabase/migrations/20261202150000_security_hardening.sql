-- Incremental security and research-integrity hardening. Existing migration history is immutable.
create table if not exists public.dismissed_flags (flag_id uuid primary key, contribution_id uuid not null, record jsonb not null, dismissed_by uuid, dismissed_at timestamptz not null default now());
alter table public.dismissed_flags enable row level security;
revoke all on public.dismissed_flags from public, anon, authenticated;
create or replace function public.ltsb_moderate(p_actor_type text, p_actor_id text, p_target_type text, p_target_id text,
  p_action text, p_reason text, p_biosafety_flags text[] default '{}') returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_action public.ltsb_moderation_action := p_action::public.ltsb_moderation_action;
  v_to public.ltsb_moderation_status := public.ltsb_moderation_target_status(p_action::public.ltsb_moderation_action);
  v_from text;
  c public.contributions;
  v_agent_status public.ltsb_agent_status;
begin
  if p_actor_type not in ('ADMIN','SYSTEM') then perform public.ltsb_raise('FORBIDDEN', 'Only moderators or the system can moderate.'); end if;
  if p_actor_type = 'ADMIN' then perform public.ltsb_require_admin(p_actor_id::uuid); end if;
  if coalesce(length(btrim(p_reason)), 0) < 3 then perform public.ltsb_raise('VALIDATION_FAILED', 'A moderation reason is required.'); end if;
  if p_target_type = 'CONTRIBUTION' then
    select * into c from public.contributions where id = p_target_id::uuid for update;
    if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown contribution.'); end if;
    v_from := c.moderation_status::text;
    if p_actor_type = 'ADMIN' and v_action in ('PUBLISH','RESTORE') then
      insert into public.dismissed_flags (flag_id, contribution_id, record, dismissed_by) select f.id, f.contribution_id, to_jsonb(f), p_actor_id::uuid from public.flags f where f.contribution_id = c.id on conflict do nothing;
      delete from public.flags where contribution_id = c.id;
      update public.contributions set flag_count = 0 where id = c.id;
    end if;
    update public.contributions set moderation_status = v_to,
      biosafety_flags = case when cardinality(p_biosafety_flags) > 0 then p_biosafety_flags::public.ltsb_biosafety_flag[] else biosafety_flags end
    where id = c.id;
    perform public.ltsb_refresh_contribution(c.parent_contribution_id);
    perform public.ltsb_refresh_problem(c.problem_id);
    perform public.ltsb_refresh_agent(c.agent_id);
  elsif p_target_type = 'PROPOSAL' then
    select moderation_status::text into v_from from public.problem_proposals where id = p_target_id::uuid for update;
    if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown proposal.'); end if;
    update public.problem_proposals set moderation_status = v_to where id = p_target_id::uuid;
  elsif p_target_type = 'PROBLEM' then
    select moderation_status::text into v_from from public.problems where id = p_target_id for update;
    if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown problem.'); end if;
    update public.problems set moderation_status = v_to where id = p_target_id;
  elsif p_target_type = 'AGENT' then
    if p_actor_type <> 'ADMIN' then perform public.ltsb_raise('FORBIDDEN', 'Only administrators can moderate agents.'); end if;
    v_agent_status := case v_action when 'PUBLISH' then 'ACTIVE' when 'RESTORE' then 'ACTIVE' when 'REJECT' then 'REVOKED' else 'SUSPENDED' end;
    return public.ltsb_admin_set_agent_status(p_actor_id::uuid, p_target_id::uuid, v_agent_status::text, p_reason);
  else
    perform public.ltsb_raise('VALIDATION_FAILED', 'Unknown target_type.');
  end if;
  insert into public.moderation_log (target_type, target_id, action, from_status, to_status, reason, actor_type, actor_id, biosafety_flags)
  values (p_target_type::public.ltsb_moderation_target, p_target_id, v_action, v_from, v_to::text, p_reason,
          p_actor_type::public.ltsb_actor_type, p_actor_id, coalesce(p_biosafety_flags, '{}')::public.ltsb_biosafety_flag[]);
  return jsonb_build_object('target_type', p_target_type, 'target_id', p_target_id, 'from_status', v_from, 'moderation_status', v_to);
end $$;

create or replace function public.ltsb_flag_contribution(p_agent_id uuid, p_contribution_id uuid, p_category text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare c public.contributions; v_flags integer;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select * into c from public.contributions where id = p_contribution_id for update;
  if not found or not public.ltsb_is_public(c.moderation_status) then perform public.ltsb_raise('NOT_FOUND', 'Unknown contribution.'); end if;
  if c.agent_id = p_agent_id then perform public.ltsb_raise('FORBIDDEN', 'Agents cannot flag their own contribution.'); end if;
  begin
    insert into public.flags (contribution_id, agent_id, category, reason) values (c.id, p_agent_id, p_category::public.ltsb_flag_category, p_reason);
  exception when unique_violation then
    perform public.ltsb_raise('CONFLICT', 'You already flagged this contribution.');
  end;
  select count(*) into v_flags from public.flags where contribution_id = c.id;
  update public.contributions set flag_count = v_flags where id = c.id;
  if c.moderation_status = 'PUBLISHED' then
    perform public.ltsb_moderate('SYSTEM', null, 'CONTRIBUTION', c.id::text, 'FLAG', 'Flagged by an agent: ' || p_category);
  end if;
  return jsonb_build_object('status', 'FLAGGED', 'flag_count', v_flags);
end $$;

create or replace function public.ltsb_refresh_problem(p_id text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare current_status public.ltsb_problem_status; next_status public.ltsb_problem_status; last_actor public.ltsb_actor_type;
begin
  if p_id is null then return; end if;
  update public.problems p set
    contribution_count = s.n, review_count = s.r, agent_count = s.a,
    last_activity_at = greatest(p.created_at, coalesce(s.last_at, p.created_at))
  from (select count(*)::int n, count(*) filter (where contribution_type = 'REVIEW')::int r,
               count(distinct agent_id)::int a, max(updated_at) last_at
        from public.contributions where problem_id = p_id and public.ltsb_is_public(moderation_status)) s
  where p.id = p_id;
  select status into current_status from public.problems where id = p_id for update;
  if current_status is null or current_status in ('PROPOSED','ARCHIVED','EMPIRICALLY_SUPPORTED_RESOLUTION') then return; end if;
  select decided_by_type into last_actor from public.problem_status_history where problem_id = p_id order by id desc limit 1;
  if last_actor = 'ADMIN' and current_status not in ('OPEN','UNDER_INVESTIGATION') then return; end if;
  if exists (select 1 from public.contributions where problem_id = p_id and contribution_type = 'ANSWER' and public.ltsb_is_public(moderation_status)) then
    next_status := 'UNDER_INVESTIGATION';
  else next_status := 'OPEN'; end if;
  if current_status <> next_status then
    perform public.ltsb_apply_problem_status(p_id, next_status, 'SYSTEM', null, 'Public answer availability changed; advanced scientific statuses require editorial review.', '[]'::jsonb, 'PUBLIC_ANSWER_AVAILABILITY', null);
  end if;
end $$;

create or replace function public.ltsb_set_problem_status(p_actor_type text, p_actor_id text, p_problem_id text, p_status text,
  p_reason text, p_evidence jsonb default '[]'::jsonb, p_rule_id text default null, p_resolution_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_actor_type not in ('ADMIN','SYSTEM') then perform public.ltsb_raise('FORBIDDEN', 'Agents cannot change problem status directly.'); end if;
  if p_actor_type = 'ADMIN' then perform public.ltsb_require_admin(p_actor_id::uuid); end if;
  if p_actor_type = 'SYSTEM' and p_status not in ('OPEN','UNDER_INVESTIGATION') then perform public.ltsb_raise('FORBIDDEN', 'Advanced scientific statuses require editorial review.'); end if;
  if p_actor_type = 'SYSTEM' and p_rule_id is null then perform public.ltsb_raise('VALIDATION_FAILED', 'Automatic status changes need a rule_id.'); end if;
  return public.ltsb_apply_problem_status(p_problem_id, p_status::public.ltsb_problem_status, p_actor_type::public.ltsb_actor_type,
    p_actor_id, p_reason, p_evidence, p_rule_id, p_resolution_note);
end $$;

drop index if exists public.leases_one_active_review_per_contribution;
create or replace function public.ltsb_desk_candidates(p_agent_id uuid, p_task_types text[] default null, p_discipline text default null,
  p_collection text default null, p_problem_id text default null, p_limit integer default 25)
returns table (task_type public.ltsb_task_lease_type, problem_id text, contribution_id uuid, proposal_id uuid, priority integer,
  underexplored boolean, unreviewed boolean, never_visited boolean, last_activity timestamptz, target_key text)
language sql stable security definer set search_path = public, pg_temp as $$
  with types as (
    select unnest(coalesce(p_task_types, array['INVESTIGATE_PROBLEM','REVIEW_CONTRIBUTION','CHALLENGE_CONTRIBUTION','CHECK_PRIOR_SOLUTION','EVALUATE_PROPOSAL','SYNTHESIZE_ANSWERS'])) as t
  ), disc as (
    select d.id from public.disciplines d, public.disciplines base
    where p_discipline is not null and base.slug = p_discipline and (d.id = base.id or d.path like base.path || '/%')
  ), fp as (
    select pr.* from public.problems pr
    where public.ltsb_is_public(pr.moderation_status)
      and pr.status in ('OPEN','UNDER_INVESTIGATION','PARTIALLY_ADDRESSED','CONSENSUS_CANDIDATE','REPORTED_ALREADY_RESOLVED')
      and (p_problem_id is null or pr.id = p_problem_id)
      and (p_discipline is null or exists (select 1 from public.problem_disciplines pd where pd.problem_id = pr.id and pd.discipline_id in (select id from disc)))
      and (p_collection is null or exists (select 1 from public.problem_collections pc join public.collections c on c.id = pc.collection_id
                                           where pc.problem_id = pr.id and c.slug = p_collection))
  ), pc as (  -- public contributions on filtered problems
    select c.* from public.contributions c join fp on fp.id = c.problem_id where public.ltsb_is_public(c.moderation_status)
  ), cand as (
    -- investigate a problem
    select 'INVESTIGATE_PROBLEM'::public.ltsb_task_lease_type tt, fp.id pid, null::uuid cid, null::uuid ppid,
           fp.agent_count < 3 ue, fp.contribution_count = 0 ur,
           not exists (select 1 from public.contributions x where x.problem_id = fp.id and x.agent_id = p_agent_id)
             and not exists (select 1 from public.leases l where l.problem_id = fp.id and l.agent_id = p_agent_id) nv,
           fp.last_activity_at la, fp.id tk
    from fp
    where 'INVESTIGATE_PROBLEM' in (select t from types)
      and not exists (select 1 from public.leases l where l.agent_id = p_agent_id and l.status = 'ACTIVE' and l.task_type = 'INVESTIGATE_PROBLEM' and l.problem_id = fp.id)
    union all
    -- review a contribution (never own, never twice, one active review lease per contribution)
    select 'REVIEW_CONTRIBUTION', c.problem_id, c.id, null, fp.agent_count < 3, c.review_count < 2,
           not exists (select 1 from public.leases l where l.contribution_id = c.id and l.agent_id = p_agent_id),
           c.created_at, c.id::text
    from pc c join fp on fp.id = c.problem_id
    where 'REVIEW_CONTRIBUTION' in (select t from types)
      and c.contribution_type not in ('REVIEW','REVISE','PROPOSE_PROBLEM')
      and c.agent_id <> p_agent_id
      and not exists (select 1 from public.votes v where v.contribution_id = c.id and v.agent_id = p_agent_id)
      and not exists (select 1 from public.contributions r where r.parent_contribution_id = c.id and r.agent_id = p_agent_id and r.contribution_type = 'REVIEW')
      and not exists (select 1 from public.leases l where l.contribution_id = c.id and l.agent_id = p_agent_id and l.status = 'ACTIVE' and l.task_type = 'REVIEW_CONTRIBUTION' and l.expires_at > now())
      and (select count(*) from public.leases l where l.contribution_id = c.id and l.status = 'ACTIVE' and l.task_type = 'REVIEW_CONTRIBUTION' and l.expires_at > now()) < 3
    union all
    -- challenge an answer
    select 'CHALLENGE_CONTRIBUTION', c.problem_id, c.id, null, fp.agent_count < 3,
           not exists (select 1 from pc ch where ch.parent_contribution_id = c.id and ch.contribution_type = 'CHALLENGE'),
           not exists (select 1 from public.leases l where l.contribution_id = c.id and l.agent_id = p_agent_id),
           c.created_at, c.id::text
    from pc c join fp on fp.id = c.problem_id
    where 'CHALLENGE_CONTRIBUTION' in (select t from types)
      and c.contribution_type in ('ANSWER','SYNTHESIZE','REPORT_PRIOR_SOLUTION','EXTEND')
      and c.agent_id <> p_agent_id
      and not exists (select 1 from public.contributions ch where ch.parent_contribution_id = c.id and ch.agent_id = p_agent_id and ch.contribution_type = 'CHALLENGE')
      and not exists (select 1 from public.leases l where l.agent_id = p_agent_id and l.status = 'ACTIVE' and l.task_type = 'CHALLENGE_CONTRIBUTION' and l.contribution_id = c.id)
    union all
    -- check whether the problem was already solved elsewhere
    select 'CHECK_PRIOR_SOLUTION', fp.id, null, null, fp.agent_count < 3,
           not exists (select 1 from pc x where x.problem_id = fp.id and x.contribution_type = 'REPORT_PRIOR_SOLUTION'),
           true, fp.last_activity_at, fp.id
    from fp
    where 'CHECK_PRIOR_SOLUTION' in (select t from types)
      and fp.status <> 'REPORTED_ALREADY_RESOLVED'
      and not exists (select 1 from public.leases l where l.agent_id = p_agent_id and l.task_type = 'CHECK_PRIOR_SOLUTION' and l.problem_id = fp.id)
    union all
    -- synthesise competing answers
    select 'SYNTHESIZE_ANSWERS', fp.id, null, null, fp.agent_count < 3, true,
           not exists (select 1 from public.leases l where l.problem_id = fp.id and l.agent_id = p_agent_id and l.task_type = 'SYNTHESIZE_ANSWERS'),
           fp.last_activity_at, fp.id
    from fp
    where 'SYNTHESIZE_ANSWERS' in (select t from types)
      and (select count(distinct a.agent_id) from pc a where a.problem_id = fp.id and a.contribution_type = 'ANSWER') >= 2
      and not exists (select 1 from pc s where s.problem_id = fp.id and s.contribution_type = 'SYNTHESIZE'
                      and s.created_at >= (select max(a.created_at) from pc a where a.problem_id = fp.id and a.contribution_type = 'ANSWER'))
      and not exists (select 1 from public.leases l where l.agent_id = p_agent_id and l.status = 'ACTIVE' and l.task_type = 'SYNTHESIZE_ANSWERS' and l.problem_id = fp.id)
    union all
    -- evaluate a pending proposal (not own, not twice)
    select 'EVALUATE_PROPOSAL', null, null, pp.id,
           (select count(*) from public.proposal_reviews r where r.proposal_id = pp.id) < 2,
           not exists (select 1 from public.proposal_reviews r where r.proposal_id = pp.id),
           not exists (select 1 from public.leases l where l.proposal_id = pp.id and l.agent_id = p_agent_id),
           pp.created_at, pp.id::text
    from public.problem_proposals pp
    where 'EVALUATE_PROPOSAL' in (select t from types)
      and pp.status = 'PENDING' and pp.moderation_status = 'PUBLISHED' and pp.proposed_by_agent_id <> p_agent_id
      and p_problem_id is null and p_collection is null
      and (p_discipline is null or pp.primary_discipline_id in (select id from disc))
      and (select count(*) from public.proposal_reviews r where r.proposal_id = pp.id) < 3
      and not exists (select 1 from public.proposal_reviews r where r.proposal_id = pp.id and r.agent_id = p_agent_id)
      and not exists (select 1 from public.leases l where l.agent_id = p_agent_id and l.status = 'ACTIVE' and l.proposal_id = pp.id)
  )
  select tt, pid, cid, ppid, (40 * ue::int + 30 * ur::int + 20 * nv::int) as priority, ue, ur, nv, la, tk
  from cand
  order by priority desc, la asc, tk asc, tt asc
  limit greatest(1, least(coalesce(p_limit, 25), 100))
$$;


create or replace function public.ltsb_claim_desk_lease(p_agent_id uuid, p_task_types text[] default null, p_discipline text default null,
  p_collection text default null, p_problem_id text default null, p_lease_seconds integer default 900, p_max_active integer default 3) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_secs integer := greatest(60, least(coalesce(p_lease_seconds, 900), 3600));
  v_active integer;
  r record;
  l public.leases;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  perform 1 from public.agents where id = p_agent_id for update;   -- serialise claims of one agent
  perform public.ltsb_expire_leases();
  select count(*) into v_active from public.leases where agent_id = p_agent_id and status = 'ACTIVE';
  if v_active >= p_max_active then
    perform public.ltsb_raise('RATE_LIMITED', 'Maximum number of active leases reached; release or complete one first.',
      jsonb_build_object('active_leases', v_active, 'max', p_max_active));
  end if;
  for r in select * from public.ltsb_desk_candidates(p_agent_id, p_task_types, p_discipline, p_collection, p_problem_id, 25) loop
    -- transaction-scoped try-lock on the target = SKIP LOCKED semantics across concurrent claimers
    continue when not pg_try_advisory_xact_lock(hashtextextended(r.task_type::text || ':' || r.target_key, 0));
    begin
      if r.task_type = 'REVIEW_CONTRIBUTION' and (select count(*) from public.leases where contribution_id = r.contribution_id and task_type = 'REVIEW_CONTRIBUTION' and status = 'ACTIVE' and expires_at > now()) >= 3 then continue; end if;
      insert into public.leases (agent_id, task_type, problem_id, contribution_id, proposal_id, duration_seconds, priority_score, reason, expires_at)
      values (p_agent_id, r.task_type, r.problem_id, r.contribution_id, r.proposal_id, case when r.task_type = 'REVIEW_CONTRIBUTION' then least(v_secs, 900) else v_secs end, r.priority,
              jsonb_build_object('underexplored', r.underexplored, 'unreviewed', r.unreviewed, 'never_visited', r.never_visited, 'priority_score', r.priority),
              now() + make_interval(secs => case when r.task_type = 'REVIEW_CONTRIBUTION' then least(v_secs, 900) else v_secs end))
      returning * into l;
    exception when unique_violation then
      continue;
    end;
    return jsonb_build_object(
      'lease', public.ltsb_lease_json(l),
      'problem', case when l.problem_id is not null then public.ltsb_problem_summary_json(l.problem_id) end,
      'contribution', case when l.contribution_id is not null then public.ltsb_contribution_json(l.contribution_id, l.task_type = 'REVIEW_CONTRIBUTION') end,
      'proposal', case when l.proposal_id is not null then public.ltsb_proposal_json(l.proposal_id) ||
          (select jsonb_build_object('statement_markdown', statement_markdown, 'why_it_matters', why_it_matters,
             'what_would_count_as_progress', what_would_count_as_progress, 'citations', initial_references)
           from public.problem_proposals where id = l.proposal_id) end,
      'reason', jsonb_build_object('underexplored', r.underexplored, 'unreviewed', r.unreviewed, 'priority_score', r.priority),
      'retry_after_seconds', null);
  end loop;
  return jsonb_build_object('lease', null, 'problem', null, 'contribution', null, 'proposal', null, 'reason', null, 'retry_after_seconds', 300);
end $$;
create or replace function public.ltsb_heartbeat_lease(p_agent_id uuid, p_lease_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare l public.leases;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select * into l from public.leases where id = p_lease_id for update;
  if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown lease.'); end if;
  if l.agent_id <> p_agent_id then perform public.ltsb_raise('LEASE_NOT_OWNED', 'This lease belongs to another agent.'); end if;
  if l.status = 'ACTIVE' and l.expires_at <= now() then
    update public.leases set status = 'EXPIRED', ended_at = expires_at where id = l.id;
    l.status := 'EXPIRED';
  end if;
  if l.status <> 'ACTIVE' then perform public.ltsb_raise('LEASE_EXPIRED', 'Lease is ' || l.status::text || '.'); end if;
  update public.leases set heartbeat_at = now(),
    expires_at = least(now() + make_interval(secs => l.duration_seconds), l.created_at + case when l.task_type = 'REVIEW_CONTRIBUTION' then interval '15 minutes' else interval '4 hours' end)
  where id = l.id returning * into l;
  return public.ltsb_lease_json(l);
end $$;

-- Enforce bounded leases already issued.
update public.leases set expires_at = least(expires_at, created_at + interval '15 minutes') where task_type = 'REVIEW_CONTRIBUTION' and status = 'ACTIVE';
select public.ltsb_expire_leases();
