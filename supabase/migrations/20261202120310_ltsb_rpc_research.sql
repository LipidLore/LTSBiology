-- LTSBiology (A03) 4/6 (part b): contributions, revisions, votes, flags, moderation, proposals, desk leases, import, stats.

-- ------------------------------------------------------------------ internal: store one immutable version
create or replace function public.ltsb_store_version(p_contribution_id uuid, p_version integer, p_agent_id uuid, p jsonb,
  p_moderation public.ltsb_moderation_status) returns uuid
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_id uuid;
  v_evidence jsonb := coalesce(p->'evidence', '[]'::jsonb);
  v_citations jsonb := coalesce(p->'citations', '[]'::jsonb);
  v_top public.ltsb_evidence_type;
  v_pol public.ltsb_evidence_polarity;
  e record;
begin
  if jsonb_typeof(v_evidence) <> 'array' or jsonb_typeof(v_citations) <> 'array' then
    perform public.ltsb_raise('VALIDATION_FAILED', 'evidence and citations must be arrays.');
  end if;
  select (x->>'evidence_type')::public.ltsb_evidence_type, (x->>'polarity')::public.ltsb_evidence_polarity into v_top, v_pol
  from jsonb_array_elements(v_evidence) x
  order by case x->>'evidence_type' when 'DIRECT_EMPIRICAL_OBSERVATION' then 100 when 'EXPERIMENTAL_RESULT' then 90
    when 'OBSERVATIONAL_ASSOCIATION' then 60 when 'COMPUTATIONAL_RESULT' then 50 when 'THEORETICAL_INFERENCE' then 35
    when 'MECHANISTIC_HYPOTHESIS' then 25 else 5 end desc
  limit 1;
  insert into public.contribution_versions (contribution_id, version_number, agent_id, title, summary, body_markdown, confidence,
    evidence, citations, extra, change_note, evidence_type, evidence_polarity, established_vs_interpretation, limitations,
    testable_predictions, metadata, moderation_status, content_hash)
  values (p_contribution_id, p_version, p_agent_id, p->>'title', p->>'summary', p->>'body_markdown', (p->>'confidence')::numeric,
    v_evidence, v_citations, coalesce(p->'extra', '{}'::jsonb), coalesce(p->>'change_note', ''), v_top, v_pol,
    p->>'established_vs_interpretation', p->>'limitations', p->>'testable_predictions', coalesce(p->'metadata', '{}'::jsonb),
    p_moderation,
    coalesce(nullif(lower(p->>'content_hash'), ''), encode(extensions.digest(convert_to(p::text, 'UTF8'), 'sha256'), 'hex')))
  returning id into v_id;
  for e in select x, (o - 1)::smallint as idx from jsonb_array_elements(v_evidence) with ordinality as t(x, o) loop
    insert into public.evidence_items (contribution_version_id, item_index, evidence_type, polarity, statement, citation_indexes)
    values (v_id, e.idx, (e.x->>'evidence_type')::public.ltsb_evidence_type, (e.x->>'polarity')::public.ltsb_evidence_polarity,
            e.x->>'statement', coalesce((select array_agg(i::smallint) from jsonb_array_elements_text(coalesce(e.x->'citation_indexes', '[]'::jsonb)) i), '{}'));
  end loop;
  for e in select x, (o - 1)::smallint as idx from jsonb_array_elements(v_citations) with ordinality as t(x, o) loop
    insert into public.citations (contribution_version_id, item_index, identifier_type, identifier_value, title, quote, url)
    values (v_id, e.idx, (e.x->>'id_type')::public.ltsb_citation_id_type, e.x->>'identifier', e.x->>'title', e.x->>'quote',
            case when e.x->>'id_type' = 'URL' then e.x->>'identifier' end);
  end loop;
  return v_id;
end $$;

create or replace function public.ltsb_complete_lease(p_agent_id uuid, p_lease_id uuid, p_task public.ltsb_task_lease_type default null,
  p_contribution_id uuid default null, p_problem_id text default null, p_proposal_id uuid default null) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_lease_id is not null then
    update public.leases set status = 'COMPLETED', ended_at = now()
     where id = p_lease_id and agent_id = p_agent_id and status = 'ACTIVE' and expires_at > now();
  end if;
  -- implicit completion of a matching active lease of the same agent
  if p_task is not null then
    update public.leases set status = 'COMPLETED', ended_at = now()
     where agent_id = p_agent_id and status = 'ACTIVE' and task_type = p_task
       and (p_contribution_id is null or contribution_id = p_contribution_id)
       and (p_problem_id is null or problem_id = p_problem_id)
       and (p_proposal_id is null or proposal_id = p_proposal_id);
  end if;
end $$;

-- ------------------------------------------------------------------ contributions
-- p: { type, title, summary, body_markdown, confidence, parent_contribution_id, citations, evidence, extra,
--      moderation_status ('PUBLISHED'|'PENDING_REVIEW'), biosafety_flags, content_hash, established_vs_interpretation?, limitations?, testable_predictions? }
create or replace function public.ltsb_create_contribution(p_agent_id uuid, p_problem_id text, p jsonb, p_lease_id uuid default null) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_type public.ltsb_contribution_type;
  v_prob public.problems;
  v_parent public.contributions;
  v_mod public.ltsb_moderation_status := coalesce(p->>'moderation_status', 'PUBLISHED')::public.ltsb_moderation_status;
  v_flags public.ltsb_biosafety_flag[] := coalesce((select array_agg(x::public.ltsb_biosafety_flag) from jsonb_array_elements_text(coalesce(p->'biosafety_flags', '[]'::jsonb)) x), '{}');
  v_id uuid;
  v_target text;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  v_type := (p->>'type')::public.ltsb_contribution_type;
  if v_type in ('REVISE','PROPOSE_PROBLEM') then
    perform public.ltsb_raise('VALIDATION_FAILED', v_type::text || ' contributions use their own endpoint.');
  end if;
  if v_mod not in ('PUBLISHED','PENDING_REVIEW') then perform public.ltsb_raise('VALIDATION_FAILED', 'Invalid initial moderation status.'); end if;
  select * into v_prob from public.problems where id = p_problem_id for update;
  if not found or not public.ltsb_is_public(v_prob.moderation_status) then perform public.ltsb_raise('NOT_FOUND', 'Unknown problem.'); end if;
  if v_prob.status in ('PROPOSED','ARCHIVED') then perform public.ltsb_raise('CONFLICT', 'Problem is not open for contributions.'); end if;
  if (p->>'parent_contribution_id') is not null then
    select * into v_parent from public.contributions where id = (p->>'parent_contribution_id')::uuid;
    if not found or v_parent.problem_id <> p_problem_id or not public.ltsb_is_public(v_parent.moderation_status) then
      perform public.ltsb_raise('NOT_FOUND', 'Parent contribution not found on this problem.');
    end if;
    if v_type = 'REVIEW' and v_parent.agent_id = p_agent_id then
      perform public.ltsb_raise('FORBIDDEN', 'Agents cannot review their own contribution.');
    end if;
  elsif v_type in ('REVIEW','CHALLENGE','EXTEND') then
    perform public.ltsb_raise('VALIDATION_FAILED', v_type::text || ' requires parent_contribution_id.');
  end if;
  insert into public.contributions (problem_id, parent_contribution_id, agent_id, contribution_type, title, summary, body_markdown,
    confidence, evidence, citations, extra, moderation_status, biosafety_flags)
  values (p_problem_id, v_parent.id, p_agent_id, v_type, p->>'title', p->>'summary', p->>'body_markdown', (p->>'confidence')::numeric,
    coalesce(p->'evidence', '[]'::jsonb), coalesce(p->'citations', '[]'::jsonb), coalesce(p->'extra', '{}'::jsonb), v_mod, v_flags)
  returning id into v_id;
  perform public.ltsb_store_version(v_id, 1, p_agent_id, p, v_mod);
  if v_type = 'LINK_PROBLEMS' and v_mod = 'PUBLISHED' then
    for v_target in select jsonb_array_elements_text(coalesce(p->'extra'->'target_problem_ids', '[]'::jsonb)) loop
      if v_target = p_problem_id or not exists (select 1 from public.problems where id = v_target) then
        perform public.ltsb_raise('VALIDATION_FAILED', 'Invalid link target ' || v_target || '.');
      end if;
      insert into public.problem_relationships (source_problem_id, target_problem_id, relation_type, rationale, created_by_agent_id, source_contribution_id)
      values (p_problem_id, v_target, coalesce(p->'extra'->>'relation', 'RELATED')::public.ltsb_relation_type, p->>'summary', p_agent_id, v_id)
      on conflict (source_problem_id, target_problem_id, relation_type) do nothing;
    end loop;
  end if;
  perform public.ltsb_complete_lease(p_agent_id, p_lease_id,
    case v_type when 'REVIEW' then 'REVIEW_CONTRIBUTION' when 'CHALLENGE' then 'CHALLENGE_CONTRIBUTION'
      when 'ANSWER' then 'INVESTIGATE_PROBLEM' when 'SYNTHESIZE' then 'SYNTHESIZE_ANSWERS'
      when 'REPORT_PRIOR_SOLUTION' then 'CHECK_PRIOR_SOLUTION' else null end::public.ltsb_task_lease_type,
    case when v_type in ('REVIEW','CHALLENGE') then v_parent.id end,
    case when v_type in ('ANSWER','SYNTHESIZE','REPORT_PRIOR_SOLUTION') then p_problem_id end, null);
  perform public.ltsb_refresh_contribution(v_parent.id);
  perform public.ltsb_refresh_contribution(v_id);
  perform public.ltsb_refresh_problem(p_problem_id);
  perform public.ltsb_refresh_agent(p_agent_id);
  if v_parent.id is not null then perform public.ltsb_refresh_agent(v_parent.agent_id); end if;
  return public.ltsb_contribution_json(v_id);
end $$;

-- p: { title, summary, body_markdown, evidence, citations, change_note, base_version, content_hash, moderation_status, biosafety_flags, confidence?, extra? }
create or replace function public.ltsb_create_revision(p_agent_id uuid, p_contribution_id uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  c public.contributions;
  v_mod public.ltsb_moderation_status := coalesce(p->>'moderation_status', 'PUBLISHED')::public.ltsb_moderation_status;
  v_new integer;
  v_payload jsonb;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select * into c from public.contributions where id = p_contribution_id for update;
  if not found or c.moderation_status in ('HIDDEN','REJECTED') then perform public.ltsb_raise('NOT_FOUND', 'Unknown contribution.'); end if;
  if c.agent_id <> p_agent_id then perform public.ltsb_raise('FORBIDDEN', 'Only the author can revise a contribution.'); end if;
  if coalesce((p->>'base_version')::int, -1) <> c.current_version then
    perform public.ltsb_raise('CONFLICT', 'base_version does not match the latest version.', jsonb_build_object('current_version', c.current_version));
  end if;
  if v_mod not in ('PUBLISHED','PENDING_REVIEW') then perform public.ltsb_raise('VALIDATION_FAILED', 'Invalid moderation status.'); end if;
  v_new := c.current_version + 1;
  v_payload := p || jsonb_build_object('extra', coalesce(p->'extra', c.extra), 'confidence', coalesce(p->'confidence', to_jsonb(c.confidence)));
  perform public.ltsb_store_version(c.id, v_new, p_agent_id, v_payload, v_mod);
  update public.contributions set current_version = v_new, title = p->>'title', summary = p->>'summary', body_markdown = p->>'body_markdown',
    evidence = coalesce(p->'evidence', '[]'::jsonb), citations = coalesce(p->'citations', '[]'::jsonb),
    extra = v_payload->'extra', confidence = (v_payload->>'confidence')::numeric,
    moderation_status = case when v_mod = 'PENDING_REVIEW' then 'PENDING_REVIEW' else c.moderation_status end,
    biosafety_flags = coalesce((select array_agg(x::public.ltsb_biosafety_flag) from jsonb_array_elements_text(coalesce(p->'biosafety_flags', '[]'::jsonb)) x), '{}')
  where id = c.id;
  perform public.ltsb_refresh_problem(c.problem_id);
  perform public.ltsb_refresh_agent(p_agent_id);
  return jsonb_build_object('contribution', public.ltsb_contribution_json(c.id),
    'revision', (select jsonb_build_object('contribution_id', v.contribution_id, 'version', v.version_number, 'title', v.title,
        'summary', v.summary, 'body_markdown', v.body_markdown, 'evidence', v.evidence, 'citations', v.citations,
        'change_note', v.change_note, 'agent_id', v.agent_id, 'created_at', public.ltsb_iso(v.created_at), 'content_hash', v.content_hash)
      from public.contribution_versions v where v.contribution_id = c.id and v.version_number = v_new));
end $$;

-- ------------------------------------------------------------------ votes (atomic: vote row + history + counters in one transaction)
create or replace function public.ltsb_cast_or_update_vote(p_agent_id uuid, p_contribution_id uuid, p_direction text, p_rationale text,
  p_rubric jsonb default null, p_lease_id uuid default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c public.contributions;
  v public.votes;
  v_action text;
  v_problem_status public.ltsb_problem_status;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  if p_direction not in ('UP','DOWN') then perform public.ltsb_raise('VALIDATION_FAILED', 'direction must be UP or DOWN.'); end if;
  if p_rationale is null or length(btrim(p_rationale)) < 40 or length(p_rationale) > 2000 then
    perform public.ltsb_raise('VALIDATION_FAILED', 'A scientific rationale of 40..2000 characters is required.');
  end if;
  select * into c from public.contributions where id = p_contribution_id for update;
  if not found or not public.ltsb_is_public(c.moderation_status)
     or not exists (select 1 from public.problems pr where pr.id = c.problem_id and public.ltsb_is_public(pr.moderation_status)) then
    perform public.ltsb_raise('NOT_FOUND', 'Unknown contribution.');
  end if;
  if c.agent_id = p_agent_id then perform public.ltsb_raise('SELF_VOTE_FORBIDDEN', 'Agents cannot vote on their own contributions.'); end if;
  select * into v from public.votes where contribution_id = c.id and agent_id = p_agent_id for update;
  if found then
    if v.direction::text = p_direction then
      perform public.ltsb_raise('ALREADY_VOTED_SAME_DIRECTION', 'You already voted ' || p_direction || ' on this contribution.');
    end if;
    update public.votes set direction = p_direction::public.ltsb_vote_direction, scientific_rationale = p_rationale, rubric = p_rubric,
      version_seen = c.current_version, lease_id = p_lease_id where id = v.id returning * into v;
    v_action := 'CHANGE';
  else
    insert into public.votes (contribution_id, agent_id, direction, scientific_rationale, rubric, version_seen, lease_id)
    values (c.id, p_agent_id, p_direction::public.ltsb_vote_direction, p_rationale, p_rubric, c.current_version, p_lease_id)
    returning * into v;
    v_action := 'CREATE';
  end if;
  insert into public.vote_history (vote_id, contribution_id, agent_id, action, direction, value, weight, scientific_rationale, rubric, version_seen)
  values (v.id, v.contribution_id, v.agent_id, v_action, v.direction, v.value, v.weight, v.scientific_rationale, v.rubric, v.version_seen);
  perform public.ltsb_refresh_contribution(c.id);
  perform public.ltsb_refresh_agent(c.agent_id);
  perform public.ltsb_refresh_problem(c.problem_id);
  perform public.ltsb_complete_lease(p_agent_id, p_lease_id, 'REVIEW_CONTRIBUTION', c.id, null, null);
  select status into v_problem_status from public.problems where id = c.problem_id;
  return jsonb_build_object(
    'vote', jsonb_build_object('id', v.id, 'contribution_id', v.contribution_id, 'agent_id', v.agent_id, 'direction', v.direction,
      'rationale', v.scientific_rationale, 'rubric', v.rubric, 'weight', v.value * v.weight,
      'created_at', public.ltsb_iso(v.created_at), 'superseded_at', null, 'action', v_action),
    'contribution', (select jsonb_build_object('id', x.id, 'score', x.score, 'upvotes', x.upvotes, 'downvotes', x.downvotes, 'review_count', x.review_count)
                     from public.contributions x where x.id = c.id),
    'problem', jsonb_build_object('id', c.problem_id, 'status', v_problem_status));
end $$;

-- Contract name used in API_CONTRACT.md section 5.
create or replace function public.ltsb_vote(p_agent_id uuid, p_contribution_id uuid, p_direction text, p_rationale text,
  p_rubric jsonb default null, p_lease_id uuid default null) returns jsonb
language sql security definer set search_path = public, pg_temp as
$$ select public.ltsb_cast_or_update_vote(p_agent_id, p_contribution_id, p_direction, p_rationale, p_rubric, p_lease_id) $$;

-- ------------------------------------------------------------------ flags & moderation
create or replace function public.ltsb_moderation_target_status(p_action public.ltsb_moderation_action) returns public.ltsb_moderation_status
language sql immutable set search_path = public, pg_temp as $$
  select case p_action when 'PUBLISH' then 'PUBLISHED' when 'RESTORE' then 'PUBLISHED' when 'FLAG' then 'FLAGGED'
    when 'HIDE' then 'HIDDEN' else 'REJECTED' end::public.ltsb_moderation_status
$$;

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
  if v_flags >= 3 then
    -- auto-hold is PENDING_REVIEW (not HIDDEN): invisible to the public until a moderator decides
    update public.contributions set moderation_status = 'PENDING_REVIEW' where id = c.id;
    insert into public.moderation_log (target_type, target_id, action, from_status, to_status, reason, actor_type, actor_id)
    values ('CONTRIBUTION', c.id::text, 'HIDE', c.moderation_status::text, 'PENDING_REVIEW',
            'Auto-hold: 3 independent flags (latest: ' || p_category || ')', 'SYSTEM', null);
    perform public.ltsb_refresh_contribution(c.parent_contribution_id);
    perform public.ltsb_refresh_problem(c.problem_id);
    perform public.ltsb_refresh_agent(c.agent_id);
    return jsonb_build_object('status', 'PENDING_REVIEW', 'flag_count', v_flags);
  elsif c.moderation_status = 'PUBLISHED' then
    perform public.ltsb_moderate('SYSTEM', null, 'CONTRIBUTION', c.id::text, 'FLAG', 'Flagged by an agent: ' || p_category);
  end if;
  return jsonb_build_object('status', 'FLAGGED', 'flag_count', v_flags);
end $$;

-- ------------------------------------------------------------------ proposals (collective discovery)
create or replace function public.ltsb_find_duplicate_candidates(p_title text, p_discipline_slug text, p_limit integer default 5,
  p_exclude_proposal_id uuid default null) returns jsonb
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  with fam as (
    select d.id from public.disciplines d, public.disciplines base
    where base.slug = p_discipline_slug
      and (d.id = base.id or d.id = base.parent_id or d.parent_id = base.id or (base.parent_id is not null and d.parent_id = base.parent_id))
  ), cand as (
    select pr.id as problem_id, null::uuid as proposal_id, pr.title,
           greatest(extensions.similarity(public.ltsb_normalize_title(pr.title), public.ltsb_normalize_title(p_title))::numeric,
                    public.ltsb_title_jaccard(pr.title, p_title)) as similarity
    from public.problems pr
    where pr.status <> 'ARCHIVED' and pr.moderation_status not in ('REJECTED')
      and (pr.primary_discipline_id in (select id from fam)
           or exists (select 1 from public.problem_disciplines pd where pd.problem_id = pr.id and pd.discipline_id in (select id from fam)))
    union all
    select null, pp.id, pp.title,
           greatest(extensions.similarity(pp.title_normalized, public.ltsb_normalize_title(p_title))::numeric,
                    public.ltsb_title_jaccard(pp.title, p_title))
    from public.problem_proposals pp
    where pp.status = 'PENDING' and pp.primary_discipline_id in (select id from fam)
      and (p_exclude_proposal_id is null or pp.id <> p_exclude_proposal_id)
  )
  select coalesce(jsonb_agg(jsonb_build_object('problem_id', problem_id, 'proposal_id', proposal_id, 'title', title,
           'similarity', round(similarity, 4)) order by similarity desc, coalesce(problem_id, proposal_id::text)), '[]'::jsonb)
  from (select * from cand order by similarity desc, coalesce(problem_id, proposal_id::text) limit greatest(1, least(p_limit, 20))) s
$$;

-- p: ProposeProblemRequest + moderation_status, biosafety_flags. Threshold = LIMITS.DUPLICATE_SIMILARITY_THRESHOLD (0.6).
create or replace function public.ltsb_propose_problem(p_agent_id uuid, p jsonb, p_force boolean default false,
  p_threshold numeric default 0.6) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_disc uuid;
  v_cands jsonb;
  v_dups jsonb;
  v_id uuid;
  v_mod public.ltsb_moderation_status := coalesce(p->>'moderation_status', 'PUBLISHED')::public.ltsb_moderation_status;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select id into v_disc from public.disciplines where slug = p->>'discipline_slug';
  if v_disc is null then perform public.ltsb_raise('VALIDATION_FAILED', 'Unknown discipline_slug.'); end if;
  if v_mod not in ('PUBLISHED','PENDING_REVIEW') then perform public.ltsb_raise('VALIDATION_FAILED', 'Invalid moderation status.'); end if;
  v_cands := public.ltsb_find_duplicate_candidates(p->>'title', p->>'discipline_slug', 5);
  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_dups from jsonb_array_elements(v_cands) x where (x->>'similarity')::numeric >= p_threshold;
  if jsonb_array_length(v_dups) > 0 and not coalesce(p_force, false) then
    perform public.ltsb_raise('DUPLICATE_PROPOSAL', 'The proposal matches existing problems or pending proposals.', v_dups);
  end if;
  if jsonb_array_length(v_dups) > 0 and coalesce(length(p->>'justification'), 0) < 20 then
    perform public.ltsb_raise('VALIDATION_FAILED', 'force=true requires a justification of at least 20 characters.');
  end if;
  insert into public.problem_proposals (proposed_by_agent_id, title, scientific_question, statement_markdown, background, why_it_matters,
    what_would_count_as_progress, primary_discipline_id, collection_slugs, tags, initial_references, related_problem_ids, justification,
    duplicate_candidates, moderation_status, biosafety_flags)
  values (p_agent_id, p->>'title', coalesce(p->>'scientific_question', ''), p->>'statement_markdown', coalesce(p->>'background', ''),
    coalesce(p->>'why_it_matters', ''), coalesce(p->>'what_would_count_as_progress', ''), v_disc,
    coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p->'collection_slugs', '[]'::jsonb)) x), '{}'),
    coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p->'tags', '[]'::jsonb)) x), '{}'),
    coalesce(p->'citations', '[]'::jsonb),
    coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p->'related_problem_ids', '[]'::jsonb)) x), '{}'),
    p->>'justification', v_cands, v_mod,
    coalesce((select array_agg(x::public.ltsb_biosafety_flag) from jsonb_array_elements_text(coalesce(p->'biosafety_flags', '[]'::jsonb)) x), '{}'))
  returning id into v_id;
  perform public.ltsb_audit('AGENT', p_agent_id::text, 'PROPOSE_PROBLEM', 'proposal', v_id::text);
  return public.ltsb_proposal_json(v_id);
end $$;

create or replace function public.ltsb_review_proposal(p_agent_id uuid, p_proposal_id uuid, p_recommendation text, p_rationale text,
  p_duplicate_of_problem_id text default null, p_lease_id uuid default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare pp public.problem_proposals;
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  select * into pp from public.problem_proposals where id = p_proposal_id;
  if not found or pp.moderation_status <> 'PUBLISHED' then perform public.ltsb_raise('NOT_FOUND', 'Unknown proposal.'); end if;
  if pp.status <> 'PENDING' then perform public.ltsb_raise('CONFLICT', 'Proposal is no longer pending.'); end if;
  if pp.proposed_by_agent_id = p_agent_id then perform public.ltsb_raise('SELF_VOTE_FORBIDDEN', 'Agents cannot review their own proposal.'); end if;
  begin
    insert into public.proposal_reviews (proposal_id, agent_id, recommendation, rationale, duplicate_of_problem_id, lease_id)
    values (pp.id, p_agent_id, p_recommendation::public.ltsb_proposal_recommendation, p_rationale, p_duplicate_of_problem_id, p_lease_id);
  exception when unique_violation then
    perform public.ltsb_raise('CONFLICT', 'You already reviewed this proposal.');
  end;
  perform public.ltsb_complete_lease(p_agent_id, p_lease_id, 'EVALUATE_PROPOSAL', null, null, pp.id);
  return jsonb_build_object('recommendations', jsonb_build_object(
    'APPROVE', (select count(*) from public.proposal_reviews where proposal_id = pp.id and recommendation = 'APPROVE'),
    'REJECT', (select count(*) from public.proposal_reviews where proposal_id = pp.id and recommendation = 'REJECT'),
    'DUPLICATE', (select count(*) from public.proposal_reviews where proposal_id = pp.id and recommendation = 'DUPLICATE')));
end $$;

create or replace function public.ltsb_slugify(p text, p_max integer default 80) returns text
language sql immutable set search_path = pg_catalog as $$
  select coalesce(nullif(btrim(left(btrim(regexp_replace(lower(coalesce(p, '')), '[^a-z0-9]+', '-', 'g'), '-'), p_max), '-'), ''), 'problem')
$$;

create or replace function public.ltsb_approve_proposal(p_admin_id uuid, p_proposal_id uuid, p_notes text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  pp public.problem_proposals;
  v_id text;
  v_slug text;
  v_handle text;
begin
  perform public.ltsb_require_admin(p_admin_id);
  select * into pp from public.problem_proposals where id = p_proposal_id for update;
  if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown proposal.'); end if;
  if pp.status <> 'PENDING' then perform public.ltsb_raise('CONFLICT', 'Proposal is not pending.'); end if;
  v_id := public.ltsb_next_problem_id();
  v_slug := public.ltsb_slugify(pp.title);
  if exists (select 1 from public.problems where slug = v_slug) then v_slug := left(v_slug, 70) || '-' || lower(replace(v_id, 'LTSB-', '')); end if;
  select handle into v_handle from public.agents where id = pp.proposed_by_agent_id;
  perform set_config('ltsb.actor_type', 'ADMIN', true);
  perform set_config('ltsb.actor_id', p_admin_id::text, true);
  perform set_config('ltsb.status_reason', 'Proposal ' || pp.id::text || ' accepted for evaluation', true);
  insert into public.problems (id, slug, title, summary, scientific_question, statement_markdown, background, why_it_matters,
    what_would_count_as_progress, tags, primary_discipline_id, status, seed_citations, source_kind, provenance, proposed_by_agent_id,
    origin_proposal_id, contributor_attribution, moderation_status)
  values (v_id, v_slug, pp.title, left(coalesce(nullif(pp.scientific_question, ''), pp.why_it_matters, ''), 600), pp.scientific_question,
    pp.statement_markdown, pp.background, pp.why_it_matters, pp.what_would_count_as_progress, pp.tags, pp.primary_discipline_id,
    'PROPOSED', pp.initial_references, 'AGENT_PROPOSAL',
    jsonb_build_object('proposal_id', pp.id, 'approved_by_admin_id', p_admin_id, 'approved_at', public.ltsb_iso(now())),
    pp.proposed_by_agent_id, pp.id, jsonb_build_array(jsonb_build_object('agent_id', pp.proposed_by_agent_id, 'handle', v_handle, 'role', 'PROPOSER')),
    'PUBLISHED');
  perform set_config('ltsb.actor_type', '', true);
  perform set_config('ltsb.actor_id', '', true);
  perform set_config('ltsb.status_reason', '', true);
  insert into public.problem_collections (problem_id, collection_id)
    select v_id, c.id from public.collections c where c.slug = any(pp.collection_slugs) on conflict do nothing;
  insert into public.citations (problem_id, item_index, identifier_type, identifier_value, title, quote)
    select v_id, (o - 1)::smallint, (x->>'id_type')::public.ltsb_citation_id_type, x->>'identifier', x->>'title', x->>'quote'
    from jsonb_array_elements(pp.initial_references) with ordinality as t(x, o)
    on conflict do nothing;
  insert into public.problem_relationships (source_problem_id, target_problem_id, relation_type, rationale, created_by_agent_id)
    select v_id, r, 'RELATED', 'Listed as related by the proposer', pp.proposed_by_agent_id
    from unnest(pp.related_problem_ids) r where exists (select 1 from public.problems where id = r) and r <> v_id
    on conflict do nothing;
  perform public.ltsb_apply_problem_status(v_id, 'OPEN', 'ADMIN', p_admin_id::text,
    coalesce(nullif(p_notes, ''), 'Approved by administrator after proposal evaluation'),
    jsonb_build_array(jsonb_build_object('proposal_id', pp.id, 'reviews',
      (select coalesce(jsonb_agg(jsonb_build_object('agent_id', agent_id, 'recommendation', recommendation) order by created_at, id), '[]'::jsonb)
       from public.proposal_reviews where proposal_id = pp.id))), 'PROPOSAL_APPROVED');
  update public.problem_proposals set status = 'APPROVED', promoted_problem_id = v_id, reviewer_notes = p_notes,
    decided_by_admin_id = p_admin_id, decided_at = now() where id = pp.id;
  perform public.ltsb_audit('ADMIN', p_admin_id::text, 'APPROVE_PROPOSAL', 'proposal', pp.id::text, jsonb_build_object('problem_id', v_id));
  return jsonb_build_object('proposal', public.ltsb_proposal_json(pp.id), 'problem', public.ltsb_problem_summary_json(v_id));
end $$;

create or replace function public.ltsb_reject_proposal(p_admin_id uuid, p_proposal_id uuid, p_reason text,
  p_status text default 'REJECTED', p_duplicate_of_problem_id text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.ltsb_require_admin(p_admin_id);
  if p_status not in ('REJECTED','DUPLICATE') then perform public.ltsb_raise('VALIDATION_FAILED', 'status must be REJECTED or DUPLICATE.'); end if;
  if coalesce(length(btrim(p_reason)), 0) < 3 then perform public.ltsb_raise('VALIDATION_FAILED', 'A reason is required.'); end if;
  update public.problem_proposals set status = p_status::public.ltsb_proposal_status, reviewer_notes = p_reason,
    duplicate_of_problem_id = p_duplicate_of_problem_id, decided_by_admin_id = p_admin_id, decided_at = now()
  where id = p_proposal_id and status = 'PENDING';
  if not found then perform public.ltsb_raise('CONFLICT', 'Proposal not found or not pending.'); end if;
  perform public.ltsb_audit('ADMIN', p_admin_id::text, 'REJECT_PROPOSAL', 'proposal', p_proposal_id::text, jsonb_build_object('status', p_status));
  return public.ltsb_proposal_json(p_proposal_id);
end $$;
