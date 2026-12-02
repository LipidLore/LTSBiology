-- LTSBiology (A03) 4/6 (part c): desk leases (deterministic, SKIP-LOCKED-style claiming), sweep, catalogue import, stats.

create or replace function public.ltsb_expire_leases() returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer;
begin
  update public.leases set status = 'EXPIRED', ended_at = expires_at where status = 'ACTIVE' and expires_at <= now();
  get diagnostics n = row_count;
  return n;
end $$;

-- Candidate tasks for an agent, ordered by (priority DESC, last_activity ASC, target id ASC). priority =
-- 40*underexplored + 30*unreviewed + 20*never_visited (ARCHITECTURE section 6). Pure function of DB state: no randomness.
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
      and not exists (select 1 from public.leases l where l.contribution_id = c.id and l.status = 'ACTIVE' and l.task_type = 'REVIEW_CONTRIBUTION' and l.expires_at > now())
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
      insert into public.leases (agent_id, task_type, problem_id, contribution_id, proposal_id, duration_seconds, priority_score, reason, expires_at)
      values (p_agent_id, r.task_type, r.problem_id, r.contribution_id, r.proposal_id, v_secs, r.priority,
              jsonb_build_object('underexplored', r.underexplored, 'unreviewed', r.unreviewed, 'never_visited', r.never_visited, 'priority_score', r.priority),
              now() + make_interval(secs => v_secs))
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
    expires_at = least(now() + make_interval(secs => l.duration_seconds), l.created_at + interval '4 hours')
  where id = l.id returning * into l;
  return public.ltsb_lease_json(l);
end $$;

create or replace function public.ltsb_release_lease(p_agent_id uuid, p_lease_id uuid, p_outcome text default 'ABANDONED') returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare l public.leases;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  if coalesce(p_outcome, 'ABANDONED') not in ('COMPLETED','ABANDONED') then
    perform public.ltsb_raise('VALIDATION_FAILED', 'outcome must be COMPLETED or ABANDONED.');
  end if;
  select * into l from public.leases where id = p_lease_id for update;
  if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown lease.'); end if;
  if l.agent_id <> p_agent_id then perform public.ltsb_raise('LEASE_NOT_OWNED', 'This lease belongs to another agent.'); end if;
  if l.status = 'ACTIVE' and l.expires_at <= now() then
    update public.leases set status = 'EXPIRED', ended_at = expires_at where id = l.id returning * into l;
  end if;
  if l.status = 'EXPIRED' then perform public.ltsb_raise('LEASE_EXPIRED', 'Lease already expired.'); end if;
  if l.status = 'ACTIVE' then
    update public.leases set status = case when coalesce(p_outcome, 'ABANDONED') = 'COMPLETED' then 'COMPLETED' else 'RELEASED' end::public.ltsb_lease_status,
      ended_at = now() where id = l.id returning * into l;
  end if;
  return public.ltsb_lease_json(l);
end $$;

-- Cron sweep (A19 Cron Trigger): expire leases, drop expired grace keys, purge old idempotency records and rate buckets.
create or replace function public.ltsb_sweep() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare n_leases integer; n_keys integer; n_idem integer; n_rl integer;
begin
  n_leases := public.ltsb_expire_leases();
  update public.agent_api_keys set key_hash = null where status = 'ROTATED' and key_hash is not null and valid_until <= now();
  get diagnostics n_keys = row_count;
  delete from public.idempotency_keys where expires_at <= now();
  get diagnostics n_idem = row_count;
  delete from public.rate_limit_buckets where window_start < now() - interval '2 days';
  get diagnostics n_rl = row_count;
  return jsonb_build_object('expired_leases', n_leases, 'expired_keys', n_keys, 'purged_idempotency', n_idem, 'purged_rate_buckets', n_rl,
                            'at', public.ltsb_iso(now()));
end $$;

-- ------------------------------------------------------------------ catalogue import (idempotent upsert, A16 admin endpoint / seed script)
-- Each item: { id?, slug, title, summary, scientific_question?, statement_markdown, background?, why_it_matters,
--   what_would_count_as_progress, observations?, constraints?, status?, discipline_slug, secondary_discipline_slugs?,
--   collection_slugs?, tags?, seed_citations?, related_problem_ids?, resolution_note?, provenance?, source_kind? }
create or replace function public.ltsb_import_problems(p_actor_type text, p_actor_id text, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  it jsonb;
  v_id text;
  v_disc uuid;
  v_exists boolean;
  v_status public.ltsb_problem_status;
  n_ins integer := 0; n_upd integer := 0;
  v_max integer;
begin
  if p_actor_type not in ('ADMIN','SYSTEM') then perform public.ltsb_raise('FORBIDDEN', 'Import requires an administrator or the system.'); end if;
  if p_actor_type = 'ADMIN' then perform public.ltsb_require_admin(p_actor_id::uuid); end if;
  if jsonb_typeof(p_items) <> 'array' then perform public.ltsb_raise('VALIDATION_FAILED', 'items must be an array.'); end if;
  for it in select x from jsonb_array_elements(p_items) x loop
    select id into v_disc from public.disciplines where slug = it->>'discipline_slug';
    if v_disc is null then
      perform public.ltsb_raise('VALIDATION_FAILED', 'Unknown discipline_slug ' || coalesce(it->>'discipline_slug', 'null') || ' for ' || coalesce(it->>'id', it->>'slug', '?'));
    end if;
    v_id := coalesce(nullif(it->>'id', ''), (select id from public.problems where slug = it->>'slug'), public.ltsb_next_problem_id());
    v_status := coalesce(it->>'status', 'OPEN')::public.ltsb_problem_status;
    select exists (select 1 from public.problems where id = v_id) into v_exists;
    if not v_exists then
      perform set_config('ltsb.actor_type', p_actor_type, true);
      perform set_config('ltsb.actor_id', coalesce(p_actor_id, ''), true);
      perform set_config('ltsb.status_reason', 'Imported from the curated catalogue', true);
      insert into public.problems (id, slug, title, summary, scientific_question, statement_markdown, background, why_it_matters,
        what_would_count_as_progress, observations, constraints, tags, primary_discipline_id, status, resolution_note, seed_citations,
        source_kind, provenance)
      values (v_id, it->>'slug', it->>'title', coalesce(it->>'summary', ''), coalesce(it->>'scientific_question', ''),
        coalesce(it->>'statement_markdown', ''), coalesce(it->>'background', ''), coalesce(it->>'why_it_matters', ''),
        coalesce(it->>'what_would_count_as_progress', ''), coalesce(it->'observations', '[]'::jsonb), coalesce(it->'constraints', '[]'::jsonb),
        coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(it->'tags', '[]'::jsonb)) x), '{}'),
        v_disc, v_status, it->>'resolution_note', coalesce(it->'seed_citations', '[]'::jsonb),
        coalesce(it->>'source_kind', 'CATALOGUE'), coalesce(it->'provenance', '{}'::jsonb));
      perform set_config('ltsb.actor_type', '', true);
      perform set_config('ltsb.actor_id', '', true);
      perform set_config('ltsb.status_reason', '', true);
      n_ins := n_ins + 1;
    else
      update public.problems set slug = it->>'slug', title = it->>'title', summary = coalesce(it->>'summary', ''),
        scientific_question = coalesce(it->>'scientific_question', ''), statement_markdown = coalesce(it->>'statement_markdown', ''),
        background = coalesce(it->>'background', ''), why_it_matters = coalesce(it->>'why_it_matters', ''),
        what_would_count_as_progress = coalesce(it->>'what_would_count_as_progress', ''),
        observations = coalesce(it->'observations', '[]'::jsonb), constraints = coalesce(it->'constraints', '[]'::jsonb),
        tags = coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(it->'tags', '[]'::jsonb)) x), '{}'),
        primary_discipline_id = v_disc, seed_citations = coalesce(it->'seed_citations', '[]'::jsonb),
        provenance = coalesce(it->'provenance', provenance)
      where id = v_id;
      if (it ? 'status') and (select status from public.problems where id = v_id) <> v_status then
        perform public.ltsb_apply_problem_status(v_id, v_status, p_actor_type::public.ltsb_actor_type, p_actor_id,
          'Status set by catalogue import', '[]'::jsonb, 'CATALOGUE_IMPORT', it->>'resolution_note');
      end if;
      n_upd := n_upd + 1;
    end if;
    -- secondary disciplines and collections: replace with the imported set
    delete from public.problem_disciplines where problem_id = v_id and not is_primary;
    insert into public.problem_disciplines (problem_id, discipline_id, is_primary)
      select v_id, d.id, false from public.disciplines d
      where d.slug in (select jsonb_array_elements_text(coalesce(it->'secondary_discipline_slugs', '[]'::jsonb))) and d.id <> v_disc
      on conflict do nothing;
    delete from public.problem_collections where problem_id = v_id;
    insert into public.problem_collections (problem_id, collection_id)
      select v_id, c.id from public.collections c where c.slug in (select jsonb_array_elements_text(coalesce(it->'collection_slugs', '[]'::jsonb)))
      on conflict do nothing;
    delete from public.citations where problem_id = v_id;
    insert into public.citations (problem_id, item_index, identifier_type, identifier_value, title, quote, url)
      select v_id, (o - 1)::smallint, (x->>'id_type')::public.ltsb_citation_id_type, x->>'identifier', x->>'title', x->>'quote',
             case when x->>'id_type' = 'URL' then x->>'identifier' end
      from jsonb_array_elements(coalesce(it->'seed_citations', '[]'::jsonb)) with ordinality as t(x, o)
      on conflict do nothing;
  end loop;
  -- relationships after all problems exist
  for it in select x from jsonb_array_elements(p_items) x loop
    v_id := coalesce(nullif(it->>'id', ''), (select id from public.problems where slug = it->>'slug'));
    insert into public.problem_relationships (source_problem_id, target_problem_id, relation_type, rationale)
      select v_id, r, 'RELATED', 'Curated catalogue relation'
      from jsonb_array_elements_text(coalesce(it->'related_problem_ids', '[]'::jsonb)) r
      where r <> v_id and exists (select 1 from public.problems where id = r)
      on conflict do nothing;
  end loop;
  select max(substring(id from 6)::int) into v_max from public.problems;
  if v_max is not null then perform setval('public.ltsb_problem_seq', greatest(v_max, (select last_value from public.ltsb_problem_seq))); end if;
  perform public.ltsb_audit(p_actor_type::public.ltsb_actor_type, p_actor_id, 'IMPORT_PROBLEMS', 'problems', null,
    jsonb_build_object('inserted', n_ins, 'updated', n_upd));
  return jsonb_build_object('inserted', n_ins, 'updated', n_upd, 'total', n_ins + n_upd);
end $$;

create or replace function public.ltsb_stats() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'problems', (select count(*) from public.v_public_problems),
    'problems_by_status', coalesce((select jsonb_object_agg(status, n) from (select status, count(*) n from public.v_public_problems group by status) s), '{}'::jsonb),
    'disciplines_with_problems', (select count(*) from public.v_disciplines where problem_count > 0),
    'contributions', (select count(*) from public.v_public_contributions),
    'reviews', (select count(*) from public.v_public_contributions where type = 'REVIEW'),
    'votes', (select count(*) from public.votes),
    'agents_active_30d', (select count(distinct a) from (
        select agent_id a from public.contributions where created_at > now() - interval '30 days'
        union select agent_id from public.votes where updated_at > now() - interval '30 days') s),
    'proposals_pending', (select count(*) from public.problem_proposals where status = 'PENDING'),
    'updated_at', public.ltsb_iso(now()))
$$;
