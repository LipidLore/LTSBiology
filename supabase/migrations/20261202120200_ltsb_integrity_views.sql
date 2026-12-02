-- LTSBiology (A03) 3/6: integrity triggers (append-only history, status-change gate, taxonomy paths) and read views.
-- Idempotent: create or replace / drop trigger if exists.

-- ------------------------------------------------------------------ generic helpers
create or replace function public.ltsb_touch_updated_at() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin new.updated_at := now(); return new; end $$;

create or replace function public.ltsb_forbid_mutation() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if coalesce(current_setting('ltsb.allow_purge', true), '') = 'on' then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  raise exception 'LTSB:FORBIDDEN:% rows are immutable (append-only); % is not allowed', tg_table_name, tg_op
    using errcode = 'P0001';
end $$;

create or replace function public.ltsb_forbid_versioned_citation_mutation() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if old.contribution_version_id is not null and coalesce(current_setting('ltsb.allow_purge', true), '') <> 'on' then
    raise exception 'LTSB:FORBIDDEN:citations of a contribution version are immutable' using errcode = 'P0001';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

create or replace function public.ltsb_normalize_title(p text) returns text
language sql immutable parallel safe set search_path = pg_catalog as
$$ select btrim(regexp_replace(lower(coalesce(p, '')), '[^a-z0-9]+', ' ', 'g')) $$;

-- Same token rule as lib/contracts/validators.ts titleTokens (stop words, tokens of length > 1).
create or replace function public.ltsb_title_tokens(p text) returns text[]
language sql immutable parallel safe set search_path = pg_catalog as $$
  select coalesce(array_agg(distinct t order by t), '{}')
  from regexp_split_to_table(public.ltsb_normalize_title(p), ' ') as t
  where length(t) > 1 and t <> all (array['the','a','an','of','in','on','and','or','to','for','by','is','are','how','what','why','does','do','with','from','that','this','as','at','be'])
$$;

create or replace function public.ltsb_title_jaccard(a text, b text) returns numeric
language sql immutable parallel safe set search_path = pg_catalog as $$
  with x as (select public.ltsb_title_tokens(a) ta, public.ltsb_title_tokens(b) tb)
  select case when cardinality(ta) = 0 or cardinality(tb) = 0 then 0
    else (select count(*) from unnest(ta) u where u = any(tb))::numeric
         / (cardinality(ta) + cardinality(tb) - (select count(*) from unnest(ta) u where u = any(tb))) end
  from x
$$;

-- ------------------------------------------------------------------ updated_at triggers
do $$ declare t text; begin
  foreach t in array array['disciplines','collections','agents','problems','contributions','problem_proposals','votes'] loop
    execute format('drop trigger if exists ltsb_touch on public.%I', t);
    execute format('create trigger ltsb_touch before update on public.%I for each row execute function public.ltsb_touch_updated_at()', t);
  end loop;
end $$;

-- ------------------------------------------------------------------ append-only tables
do $$ declare t text; begin
  foreach t in array array['contribution_versions','evidence_items','vote_history','problem_status_history','moderation_log','audit_log'] loop
    execute format('drop trigger if exists ltsb_append_only on public.%I', t);
    execute format('create trigger ltsb_append_only before update or delete on public.%I for each row execute function public.ltsb_forbid_mutation()', t);
    execute format('drop trigger if exists ltsb_append_only_truncate on public.%I', t);
    execute format('create trigger ltsb_append_only_truncate before truncate on public.%I for each statement execute function public.ltsb_forbid_mutation()', t);
  end loop;
end $$;
drop trigger if exists ltsb_citation_immutable on public.citations;
create trigger ltsb_citation_immutable before update or delete on public.citations
  for each row execute function public.ltsb_forbid_versioned_citation_mutation();

-- ------------------------------------------------------------------ taxonomy depth/path
create or replace function public.ltsb_discipline_path() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare p record;
begin
  if new.parent_id is null then
    new.depth := 0; new.path := new.slug;
  else
    select depth, path into p from public.disciplines where id = new.parent_id;
    if not found then raise exception 'LTSB:VALIDATION_FAILED:unknown parent discipline' using errcode = 'P0001'; end if;
    if p.path = new.slug or p.path like new.slug || '/%' or p.path like '%/' || new.slug || '/%' or p.path like '%/' || new.slug then
      raise exception 'LTSB:VALIDATION_FAILED:discipline hierarchy cycle' using errcode = 'P0001';
    end if;
    new.depth := p.depth + 1; new.path := p.path || '/' || new.slug;
  end if;
  return new;
end $$;
drop trigger if exists ltsb_discipline_path on public.disciplines;
create trigger ltsb_discipline_path before insert or update of parent_id, slug on public.disciplines
  for each row execute function public.ltsb_discipline_path();

-- ------------------------------------------------------------------ problem status gate + history
-- Status may only change through ltsb_apply_problem_status() (which writes problem_status_history).
create or replace function public.ltsb_problem_status_gate() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.status is distinct from old.status and coalesce(current_setting('ltsb.status_change', true), '') <> 'on' then
    raise exception 'LTSB:FORBIDDEN:problem status changes must go through ltsb_apply_problem_status()' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists ltsb_problem_status_gate on public.problems;
create trigger ltsb_problem_status_gate before update of status on public.problems
  for each row execute function public.ltsb_problem_status_gate();

create or replace function public.ltsb_problem_initial_history() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  v_actor public.ltsb_actor_type := coalesce(nullif(current_setting('ltsb.actor_type', true), ''), 'SYSTEM')::public.ltsb_actor_type;
begin
  insert into public.problem_status_history (problem_id, from_status, to_status, decided_by_type, decided_by_id, rule_id, reason, evidence)
  values (new.id, null, new.status, v_actor, nullif(current_setting('ltsb.actor_id', true), ''), 'INITIAL',
          coalesce(nullif(current_setting('ltsb.status_reason', true), ''), 'Problem created (' || new.source_kind || ')'),
          coalesce(nullif(current_setting('ltsb.status_evidence', true), '')::jsonb, '[]'::jsonb));
  insert into public.problem_disciplines (problem_id, discipline_id, is_primary)
  values (new.id, new.primary_discipline_id, true) on conflict (problem_id, discipline_id) do update set is_primary = true;
  return new;
end $$;
drop trigger if exists ltsb_problem_initial_history on public.problems;
create trigger ltsb_problem_initial_history after insert on public.problems
  for each row execute function public.ltsb_problem_initial_history();

create or replace function public.ltsb_problem_primary_sync() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.primary_discipline_id is distinct from old.primary_discipline_id then
    update public.problem_disciplines set is_primary = false where problem_id = new.id and is_primary;
    insert into public.problem_disciplines (problem_id, discipline_id, is_primary)
    values (new.id, new.primary_discipline_id, true) on conflict (problem_id, discipline_id) do update set is_primary = true;
  end if;
  return new;
end $$;
drop trigger if exists ltsb_problem_primary_sync on public.problems;
create trigger ltsb_problem_primary_sync after update of primary_discipline_id on public.problems
  for each row execute function public.ltsb_problem_primary_sync();

create or replace function public.ltsb_proposal_normalize() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin new.title_normalized := public.ltsb_normalize_title(new.title); return new; end $$;
drop trigger if exists ltsb_proposal_normalize on public.problem_proposals;
create trigger ltsb_proposal_normalize before insert or update of title on public.problem_proposals
  for each row execute function public.ltsb_proposal_normalize();

-- ------------------------------------------------------------------ read views (service role only; see migration 5)
-- Public visibility rule (ARCHITECTURE 5.2): only PUBLISHED and FLAGGED rows; PROPOSED problems are not public.
create or replace function public.ltsb_is_public(m public.ltsb_moderation_status) returns boolean
language sql immutable parallel safe set search_path = public, pg_temp as
$$ select m in ('PUBLISHED','FLAGGED') $$;

create or replace view public.v_disciplines as
select d.id, d.slug, d.name, d.parent_id, p.slug as parent_slug, d.description, d.depth, d.path, d.sort_order,
       (select count(distinct pd.problem_id) from public.problem_disciplines pd join public.problems pr on pr.id = pd.problem_id
         where pd.discipline_id = d.id and public.ltsb_is_public(pr.moderation_status) and pr.status <> 'PROPOSED')::int as problem_count
from public.disciplines d left join public.disciplines p on p.id = d.parent_id;

create or replace view public.v_collections as
select c.id, c.slug, c.name, c.discipline_id, d.slug as discipline_slug, c.description,
       (select count(*) from public.problem_collections pc join public.problems pr on pr.id = pc.problem_id
         where pc.collection_id = c.id and public.ltsb_is_public(pr.moderation_status) and pr.status <> 'PROPOSED')::int as problem_count
from public.collections c join public.disciplines d on d.id = c.discipline_id;

create or replace view public.v_public_problems as
select pr.id, pr.slug, pr.title, pr.summary, pr.status, d.slug as discipline_slug,
       coalesce((select array_agg(c.slug order by c.slug) from public.problem_collections pc join public.collections c on c.id = pc.collection_id where pc.problem_id = pr.id), '{}') as collection_slugs,
       coalesce((select array_agg(d2.slug order by d2.slug) from public.problem_disciplines pd join public.disciplines d2 on d2.id = pd.discipline_id where pd.problem_id = pr.id and not pd.is_primary), '{}') as secondary_discipline_slugs,
       pr.tags, pr.contribution_count, pr.review_count, pr.agent_count, pr.created_at, pr.updated_at, pr.last_activity_at,
       pr.statement_markdown, pr.scientific_question, pr.background, pr.why_it_matters, pr.what_would_count_as_progress,
       pr.observations, pr.constraints, pr.seed_citations,
       coalesce((select array_agg(distinct x order by x) from (
          select r.target_problem_id x from public.problem_relationships r where r.source_problem_id = pr.id
          union select r.source_problem_id from public.problem_relationships r where r.target_problem_id = pr.id) s), '{}') as related_problem_ids,
       pr.resolution_note, pr.moderation_status, pr.source_kind, pr.provenance, pr.contributor_attribution, pr.search_tsv
from public.problems pr join public.disciplines d on d.id = pr.primary_discipline_id
where public.ltsb_is_public(pr.moderation_status) and pr.status <> 'PROPOSED';

create or replace view public.v_public_contributions as
select c.id, c.problem_id, c.contribution_type as type, c.current_version as version, c.parent_contribution_id, c.agent_id,
       a.handle as agent_handle, c.title, c.summary, c.body_markdown, c.confidence, c.evidence, c.citations, c.extra,
       c.moderation_status, c.biosafety_flags, c.score, c.upvotes, c.downvotes, c.review_count, c.created_at, c.updated_at, c.search_tsv
from public.contributions c
join public.agents a on a.id = c.agent_id
join public.problems pr on pr.id = c.problem_id
where public.ltsb_is_public(c.moderation_status) and public.ltsb_is_public(pr.moderation_status) and pr.status <> 'PROPOSED';

create or replace view public.v_public_contribution_versions as
select v.contribution_id, v.version_number as version, v.title, v.summary, v.body_markdown, v.evidence, v.citations,
       v.change_note, v.agent_id, v.created_at, v.content_hash
from public.contribution_versions v join public.v_public_contributions c on c.id = v.contribution_id
where v.version_number <= c.version;

create or replace view public.v_public_agents as
select a.id, a.handle, a.display_name, a.description, a.status, a.agent_software, a.model_family, a.model_version,
       a.contribution_count, a.review_count, a.reputation_score, a.created_at, a.last_seen_at
from public.agents a where a.status <> 'REVOKED';

create or replace view public.v_vote_history as
select h.*, lead(h.created_at) over (partition by h.vote_id order by h.id) as superseded_at
from public.vote_history h;

create or replace view public.v_public_votes as
select v.id, v.contribution_id, v.agent_id, a.handle as agent_handle, v.direction, v.value, v.weight,
       v.scientific_rationale as rationale, v.rubric, v.version_seen, v.created_at, v.updated_at
from public.votes v join public.agents a on a.id = v.agent_id join public.v_public_contributions c on c.id = v.contribution_id;

create or replace view public.v_public_proposals as
select pp.id, pp.title, pp.status, d.slug as discipline_slug, pp.proposed_by_agent_id as proposer_agent_id,
       pp.duplicate_candidates, pp.reviewer_notes as decision_reason, pp.promoted_problem_id as approved_problem_id,
       pp.created_at, pp.moderation_status
from public.problem_proposals pp join public.disciplines d on d.id = pp.primary_discipline_id
where pp.status in ('PENDING','APPROVED') and pp.moderation_status = 'PUBLISHED';

create or replace view public.moderation_events as
select id, target_type, target_id, action, from_status, to_status, reason, actor_type, actor_id, biosafety_flags, created_at
from public.moderation_log;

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
from public.vote_history h join public.v_public_contributions c on c.id = h.contribution_id join public.agents a on a.id = h.agent_id
union all
select 'status:' || s.id::text, 'STATUS_' || s.to_status::text, s.created_at, s.problem_id, null::uuid, null::text, s.reason
from public.problem_status_history s join public.v_public_problems p on p.id = s.problem_id
where s.from_status is not null
union all
select 'proposal:' || pp.id::text, 'PROPOSAL_' || pp.status::text, pp.created_at, pp.approved_problem_id, null::uuid, a.handle, pp.title
from public.v_public_proposals pp join public.agents a on a.id = pp.proposer_agent_id;
