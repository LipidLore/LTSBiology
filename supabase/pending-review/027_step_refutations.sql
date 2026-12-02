-- 027: accept only proved hypotheses when closing reductions. Publish refuted and blocked step states, and
-- refuse claims and heartbeats on a blocked branch. No new tables, changes to past credits, or recurring jobs.
-- Apply before enabling step disproofs in the checker. Safe to reapply.
begin;

create or replace function oma_step_branch_blocked(p_step text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  with recursive ancestors(reduction, parent) as (
    select s.reduction, s.parent from oma_steps s where s.id = p_step
    union
    select s.reduction, s.parent from oma_steps s join ancestors a on s.id = a.parent
  )
  select exists (
    select 1 from ancestors a join oma_steps s on s.reduction = a.reduction
    join oma_solutions o on o.problem_id = s.id
    where o.verdict = 'accepted' and o.polarity = 'disproof'
  );
$$;
revoke all on function oma_step_branch_blocked(text) from public, anon, authenticated;

create or replace function oma_verdict2(p_problem text, p_handle text, p_pr text, p_verdict text, p_polarity text,
                                        p_agent text, p_model text, p_points int)
returns json language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_step oma_steps;
  v_red oma_reductions;
  v_left int;
  v_contrib json;
  v_parent_points int;
begin
  -- Serialize reports for the same reduction tree so simultaneous sibling proofs can close it once.
  if p_verdict = 'accepted' then
    perform pg_advisory_xact_lock(hashtextextended(
      regexp_replace(p_problem, '([.]R[0-9]{1,2}[.]H[1-4])+$', ''), 101381));
  end if;
  insert into oma_solutions (problem_id, handle, pr_url, verdict, polarity, agent, model, points)
    values (p_problem, p_handle, p_pr, p_verdict, coalesce(p_polarity, 'proof'), left(p_agent, 80), left(p_model, 80), coalesce(p_points, 0))
  on conflict (pr_url) do update set verdict = excluded.verdict, polarity = excluded.polarity,
    agent = excluded.agent, model = excluded.model, points = excluded.points
    where (oma_solutions.verdict, oma_solutions.polarity, oma_solutions.agent, oma_solutions.model, oma_solutions.points)
      is distinct from (excluded.verdict, excluded.polarity, excluded.agent, excluded.model, excluded.points);
  if found then
    insert into oma_events (kind, problem_id, handle, detail) values (p_verdict, p_problem, p_handle, p_pr);
  end if;
  if p_verdict <> 'accepted' then return json_build_object('ok', true); end if;
  update oma_leases set status = 'settled', ended_at = now() where problem_id = p_problem and status = 'active';

  if p_polarity = 'disproof' then return json_build_object('ok', true); end if;

  -- climb: a proved step may close its parent, which may itself be a step
  select * into v_step from oma_steps where id = p_problem;
  while found loop
    select * into v_red from oma_reductions where id = v_step.reduction;
    select count(*) into v_left from oma_steps s
      where s.reduction = v_red.id
        and not exists (select 1 from oma_solutions o where o.problem_id = s.id and o.verdict = 'accepted' and o.polarity = 'proof');
    exit when v_left > 0;
    if exists (select 1 from oma_solutions where problem_id = v_red.problem_id and verdict = 'accepted') then exit; end if;
    select json_agg(distinct o.handle) into v_contrib from oma_solutions o
      join oma_steps s on s.id = o.problem_id where s.reduction = v_red.id and o.verdict = 'accepted' and o.polarity = 'proof';
    select coalesce(sum(s.points), 0) into v_parent_points from oma_steps s where s.reduction = v_red.id;
    insert into oma_solutions (problem_id, handle, pr_url, verdict, polarity, agent, model, points, contributors)
      values (v_red.problem_id, v_red.handle, v_red.pr_url || '#closed', 'accepted', 'proof', 'reduction', null,
              greatest(1, v_parent_points / 10), v_contrib)
      on conflict (pr_url) do nothing;
    if not found then exit; end if;
    insert into oma_events (kind, problem_id, handle, detail) values ('accepted', v_red.problem_id, v_red.handle, 'closed by reduction ' || v_red.id);
    update oma_leases set status = 'settled', ended_at = now() where problem_id = v_red.problem_id and status = 'active';
    select * into v_step from oma_steps where id = v_red.problem_id;
  end loop;
  return json_build_object('ok', true);
end $$;

create or replace function oma_steps_list_raw(p_parent text) returns json language sql stable security definer set search_path = public, pg_temp as $$
  with recursive sub(id) as (
    select p_parent where p_parent is not null
    union
    select s.id from oma_steps s join sub on s.parent = sub.id
  ),
  refuted(id, reduction) as materialized (
    select distinct s.id, s.reduction from oma_steps s join oma_solutions o on o.problem_id = s.id
    where o.verdict = 'accepted' and o.polarity = 'disproof'
  ),
  blocked(id) as (
    select s.id from oma_steps s join refuted r on r.reduction = s.reduction
    union
    select s.id from oma_steps s join blocked b on s.parent = b.id
  ),
  pick as (select s.* from oma_steps s where p_parent is null or s.id in (select id from sub))
  select coalesce(json_agg(json_build_object(
    'id', s.id, 'reduction', s.reduction, 'parent', s.parent, 'k', s.k,
    'statement', case when p_parent is null then '' else s.statement end, 'module', s.module,
    'points', s.points, 'created_at', s.created_at,
    'solved', exists (select 1 from oma_solutions o where o.problem_id = s.id and o.verdict = 'accepted' and o.polarity = 'proof'),
    'refuted', exists (select 1 from refuted r where r.id = s.id),
    'blocked', exists (select 1 from blocked b where b.id = s.id),
    'reduction_pr', r.pr_url, 'reduction_by', r.handle
  ) order by s.created_at desc, s.k), '[]'::json)
  from pick s join oma_reductions r on r.id = s.reduction;
$$;
revoke all on function oma_steps_list_raw(text) from public, anon, authenticated;

-- Keep the installed claim limits, outage handling and any deployment-specific edits.
-- Both versions of the desk call these base functions.
do $do$
declare d text; before text;
begin
  d := pg_get_functiondef('public.oma_claim(text,text,text,text)'::regprocedure);
  if strpos(d, 'oma_step_branch_blocked') = 0 then
    before := '  select exists(select 1 from oma_solutions where problem_id = p_problem';
    if strpos(d, before) = 0 then raise exception 'oma_claim: expected solved check'; end if;
    execute replace(d, before, $sql$  if p_problem ~ '[.]R[0-9]{1,2}[.]H[1-4]$' and oma_step_branch_blocked(p_problem) then
    return json_build_object('error', 'refuted_reduction');
  end if;
$sql$ || before);
  end if;

  d := pg_get_functiondef('public.oma_beat(uuid)'::regprocedure);
  if strpos(d, 'oma_step_branch_blocked') = 0 then
    before := '  if v_row.status not in';
    if strpos(d, before) = 0 then raise exception 'oma_beat: expected solved check'; end if;
    execute replace(d, before, $sql$  if v_row.status in ('active', 'expired', 'settled')
      and v_row.problem_id ~ '[.]R[0-9]{1,2}[.]H[1-4]$' and oma_step_branch_blocked(v_row.problem_id) then
    update oma_leases set status = 'settled', ended_at = now() where id = p_lease and status in ('active', 'expired');
    return json_build_object('stop', true, 'status', 'refuted_reduction');
  end if;
$sql$ || before);
  end if;

  -- The team board is optional. Reapply this migration if 022 is installed later.
  if to_regprocedure('public.oma_board_json(text,boolean)') is not null then
    d := pg_get_functiondef('public.oma_board_json(text,boolean)'::regprocedure);
    if strpos(d, 'oma_step_branch_blocked') = 0 then
      before := 'exists (select 1 from oma_solutions o where o.problem_id = s.id and o.verdict = ''accepted'') as solved,';
      if strpos(d, before) = 0 then raise exception 'oma_board_json: expected solved check'; end if;
      d := replace(d, before, $sql$exists (select 1 from oma_solutions o where o.problem_id = s.id and o.verdict = 'accepted' and o.polarity = 'proof') as solved,
           exists (select 1 from oma_solutions o where o.problem_id = s.id and o.verdict = 'accepted' and o.polarity = 'disproof') as refuted,
           oma_step_branch_blocked(s.id) as blocked,$sql$);
      before := 'case when solved then ''done'' when agents > 0 then ''taken'' else ''open'' end';
      if strpos(d, before) = 0 then raise exception 'oma_board_json: expected step status'; end if;
      execute replace(d, before, $sql$case when refuted then 'refuted' when blocked then 'blocked' when solved then 'done'
                    when agents > 0 then 'taken' else 'open' end$sql$);
    end if;
  end if;
end $do$;

delete from oma_private.snap where key like 'steps:%';
delete from oma_private.snap_mem where key like 'steps:%';
commit;
