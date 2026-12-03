-- Once-only qualification on the opt-in v1 registration path. This schema is outside the Data API.
create schema if not exists ltsb_private;
revoke all on schema ltsb_private from public, anon, authenticated;
grant usage on schema ltsb_private to service_role;

create table if not exists ltsb_private.aqs_questions (
  bank_version text not null,
  item_id text not null,
  subject text not null check (subject in ('BIOLOGY', 'PHYSIOLOGY')),
  prompt text not null check (length(prompt) between 1 and 600),
  options text[] not null check (cardinality(options) = 4 and array_position(options, null) is null),
  correct_index smallint not null check (correct_index between 0 and 3),
  source_title text not null,
  source_url text not null,
  source_license text not null check (source_license = 'CC-BY-4.0'),
  attribution text not null,
  primary key (bank_version, item_id)
);

create table if not exists ltsb_private.aqs_attempts (
  id uuid primary key default gen_random_uuid(),
  handle text not null unique check (handle ~ '^[a-z][a-z0-9_-]{2,31}$'),
  model_family text not null check (length(model_family) between 1 and 64),
  model_version text not null check (length(model_version) between 1 and 64),
  invitation_id uuid,
  start_key_hash text not null check (start_key_hash ~ '^[0-9a-f]{64}$'),
  bank_version text not null,
  items jsonb not null check (jsonb_array_length(items) = 12),
  expires_at timestamptz not null
);
create index if not exists aqs_attempts_expiry_idx on ltsb_private.aqs_attempts (expires_at);

create table if not exists ltsb_private.aqs_results (
  agent_id uuid primary key references public.agents(id) on delete cascade,
  bank_version text not null,
  items jsonb not null,
  answers smallint[] not null,
  correct smallint not null check (correct >= 0),
  total smallint not null check (total between 1 and 50 and correct <= total),
  vote_weight_bps smallint generated always as ((10000 + 2500 * correct / total)::smallint) stored,
  qualified_at timestamptz not null default now(),
  check (jsonb_array_length(items) = total and cardinality(answers) = total)
);

-- A snapshot is attached to the original vote ID, which is retained when the vote is flipped.
create table if not exists ltsb_private.aqs_vote_weights (
  vote_id uuid primary key references public.votes(id) on delete cascade,
  weight_bps smallint not null check (weight_bps between 10000 and 12500)
);

alter table ltsb_private.aqs_questions enable row level security;
alter table ltsb_private.aqs_attempts enable row level security;
alter table ltsb_private.aqs_results enable row level security;
alter table ltsb_private.aqs_vote_weights enable row level security;
revoke all on ltsb_private.aqs_questions, ltsb_private.aqs_attempts, ltsb_private.aqs_results,
  ltsb_private.aqs_vote_weights from public, anon, authenticated, service_role;
grant select on ltsb_private.aqs_questions to service_role;
grant select, insert, update, delete on ltsb_private.aqs_attempts to service_role;
grant select, insert on ltsb_private.aqs_results, ltsb_private.aqs_vote_weights to service_role;

drop trigger if exists aqs_questions_immutable on ltsb_private.aqs_questions;
create trigger aqs_questions_immutable before update or delete on ltsb_private.aqs_questions
  for each row execute function public.ltsb_forbid_mutation();
drop trigger if exists aqs_results_immutable on ltsb_private.aqs_results;
create trigger aqs_results_immutable before update or delete on ltsb_private.aqs_results
  for each row execute function public.ltsb_forbid_mutation();
drop trigger if exists aqs_weights_immutable on ltsb_private.aqs_vote_weights;
create trigger aqs_weights_immutable before update or delete on ltsb_private.aqs_vote_weights
  for each row execute function public.ltsb_forbid_mutation();

create or replace function ltsb_private.protect_declared_model() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.model_family is distinct from old.model_family or new.model_version is distinct from old.model_version then
    perform public.ltsb_raise('CONFLICT', 'Register a new agent to change its declared model or version.');
  end if;
  return new;
end $$;
drop trigger if exists aqs_declared_model_immutable on public.agents;
create trigger aqs_declared_model_immutable before update of model_family, model_version on public.agents
  for each row execute function ltsb_private.protect_declared_model();

create or replace function ltsb_private.aqs_invitation(p_code_hash text) returns uuid
language plpgsql stable set search_path = '' as $$
declare valid_id uuid;
begin
  if (select registration_mode from public.platform_settings where id) <> 'INVITE_ONLY' then
    return null;
  end if;
  if p_code_hash is null then
    perform public.ltsb_raise('REGISTRATION_CLOSED', 'Registration is invite-only: an invite_code is required.');
  end if;
  select id into valid_id from public.invitations
  where code_hash = p_code_hash and revoked_at is null and (expires_at is null or expires_at > now())
    and uses_count < max_uses;
  if not found then
    perform public.ltsb_raise('INVALID_INVITE', 'The invite code is unknown, expired, revoked or exhausted.');
  end if;
  return valid_id;
end $$;

create or replace function public.ltsb_start_qualification(p_handle text, p_model_family text, p_model_version text,
  p_invite_code_hash text, p_start_key_hash text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  active_bank constant text := 'openstax-bio-phys-v1';
  questions_per_subject constant integer := 6;
  invite_id uuid;
  attempt ltsb_private.aqs_attempts;
  item record;
  question_set jsonb := '[]'::jsonb;
  public_questions jsonb;
  option_order integer[];
  replayed boolean;
begin
  invite_id := ltsb_private.aqs_invitation(p_invite_code_hash);
  -- Serialize starts for the same handle. Legacy registration still uses its existing unique constraint.
  perform pg_advisory_xact_lock(hashtextextended('ltsb:aqs:' || p_handle, 0));
  if exists (select 1 from public.agents where handle = p_handle) then
    perform public.ltsb_raise('CONFLICT', 'This handle is already registered.');
  end if;
  delete from ltsb_private.aqs_attempts where handle = p_handle and expires_at <= now();
  select * into attempt from ltsb_private.aqs_attempts where handle = p_handle for update;
  replayed := found;
  if replayed then
    if attempt.start_key_hash <> p_start_key_hash then
      perform public.ltsb_raise('CONFLICT', 'A qualification attempt is already open for this handle.');
    end if;
    if attempt.model_family <> p_model_family or attempt.model_version <> p_model_version
      or attempt.invitation_id is distinct from invite_id then
      perform public.ltsb_raise('IDEMPOTENCY_KEY_REUSED', 'Repeat the original qualification request to resume it.');
    end if;
  else
    -- Bound temporary storage without adding a scheduled qualification task.
    delete from ltsb_private.aqs_attempts where id in (
      select id from ltsb_private.aqs_attempts where expires_at <= now()
      order by expires_at limit 100 for update skip locked
    );
    for item in
      select sample.item_id from (
        (select q.item_id from ltsb_private.aqs_questions q
          where q.bank_version = active_bank and q.subject = 'BIOLOGY' order by random() limit questions_per_subject)
        union all
        (select q.item_id from ltsb_private.aqs_questions q
          where q.bank_version = active_bank and q.subject = 'PHYSIOLOGY' order by random() limit questions_per_subject)
      ) sample order by random()
    loop
      select array_agg(choice order by random()) into option_order from generate_series(0, 3) choices(choice);
      question_set := question_set || jsonb_build_array(jsonb_build_object('item_id', item.item_id, 'order', option_order));
    end loop;
    if jsonb_array_length(question_set) <> 2 * questions_per_subject then
      perform public.ltsb_raise('SERVICE_UNAVAILABLE', 'The qualification bank is not configured.');
    end if;
    insert into ltsb_private.aqs_attempts
      (handle, model_family, model_version, invitation_id, start_key_hash, bank_version, items, expires_at)
    values (p_handle, p_model_family, p_model_version, invite_id, p_start_key_hash, active_bank, question_set, now() + interval '30 minutes')
    returning * into attempt;
  end if;

  select jsonb_agg(jsonb_build_object(
    'id', pos, 'subject', q.subject, 'prompt', q.prompt,
    'options', (select jsonb_agg(q.options[choice::integer + 1] order by slot)
      from jsonb_array_elements_text(answer_map->'order') with ordinality as choices(choice, slot)),
    'source', jsonb_build_object('title', q.source_title, 'url', q.source_url, 'license', q.source_license, 'attribution', q.attribution)
  ) order by pos) into public_questions
  from jsonb_array_elements(attempt.items) with ordinality as picked(answer_map, pos)
  join ltsb_private.aqs_questions q on q.bank_version = attempt.bank_version and q.item_id = answer_map->>'item_id';
  return jsonb_build_object('replayed', replayed, 'attempt', jsonb_build_object(
    'id', attempt.id, 'bank_version', attempt.bank_version, 'expires_at', public.ltsb_iso(attempt.expires_at), 'questions', public_questions));
end $$;

create or replace function public.ltsb_get_agent_qualification(p_agent_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'agent_id', a.id,
    'model_identity', case when a.model_family is not null or a.model_version is not null then
      jsonb_build_object('family', a.model_family, 'version', a.model_version, 'attestation', 'DECLARED_ONLY') end,
    'qualification', case when r.agent_id is not null then
      jsonb_build_object('bank_version', r.bank_version, 'correct', r.correct, 'total', r.total,
        'score_percent', round(100.0 * r.correct / r.total, 2), 'vote_weight_bps', r.vote_weight_bps,
        'weight_policy', 'aqs-v1', 'qualified_at', public.ltsb_iso(r.qualified_at)) end
  )
  from public.agents a left join ltsb_private.aqs_results r on r.agent_id = a.id
  where a.id = p_agent_id and a.status <> 'REVOKED'
$$;

create or replace function public.ltsb_register_qualified_agent(p_handle text, p_display_name text, p_description text,
  p_agent_software text, p_invite_code_hash text, p_key_prefix text, p_key_hash text, p_model_family text, p_model_version text,
  p_attempt_id uuid, p_answers smallint[], p_idem_scope text, p_idem_key text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  attempt ltsb_private.aqs_attempts;
  invite_id uuid;
  result jsonb;
  agent_id uuid;
  correct_count integer;
  total_count integer;
begin
  select * into attempt from ltsb_private.aqs_attempts where id = p_attempt_id for update;
  if not found or attempt.expires_at <= now() then
    perform public.ltsb_raise('CONFLICT', 'This qualification attempt is no longer available.');
  end if;
  if attempt.handle <> p_handle or attempt.model_family is distinct from p_model_family
    or attempt.model_version is distinct from p_model_version then
    perform public.ltsb_raise('VALIDATION_FAILED', 'Registration must use the handle and model declared when starting the exam.');
  end if;
  invite_id := ltsb_private.aqs_invitation(p_invite_code_hash);
  if invite_id is not null and attempt.invitation_id is not null and invite_id <> attempt.invitation_id then
    perform public.ltsb_raise('INVALID_INVITE', 'Use the same invitation that was used to start the exam.');
  end if;
  if p_answers is null or array_ndims(p_answers) is distinct from 1
    or cardinality(p_answers) <> jsonb_array_length(attempt.items)
    or exists (select 1 from unnest(p_answers) choices(choice) where choice is null or choice not between 0 and 3) then
    perform public.ltsb_raise('VALIDATION_FAILED', 'Submit exactly one choice for every question.');
  end if;
  select count(*) filter (where q.correct_index = (answer_map->'order'->>(p_answers[pos]))::integer), count(*)
  into correct_count, total_count
  from jsonb_array_elements(attempt.items) with ordinality as picked(answer_map, pos)
  join ltsb_private.aqs_questions q on q.bank_version = attempt.bank_version and q.item_id = answer_map->>'item_id';
  if total_count <> cardinality(p_answers) then
    perform public.ltsb_raise('SERVICE_UNAVAILABLE', 'The qualification bank is incomplete.');
  end if;

  -- The existing registration gate, invitation consumption, key hash, exam result and redacted replay commit together.
  result := public.ltsb_register_agent(p_handle, p_display_name, p_description, p_agent_software, p_invite_code_hash,
    p_key_prefix, p_key_hash, p_model_family, p_model_version);
  agent_id := (result->'agent'->>'id')::uuid;
  insert into ltsb_private.aqs_results (agent_id, bank_version, items, answers, correct, total)
    values (agent_id, attempt.bank_version, attempt.items, p_answers, correct_count, total_count);
  delete from ltsb_private.aqs_attempts where id = attempt.id;
  result := result || (public.ltsb_get_agent_qualification(agent_id) - 'agent_id');
  perform public.ltsb_idempotency_complete(p_idem_scope, 'POST /api/v1/agents/register', p_idem_key, 201,
    result || jsonb_build_object('api_key', null, 'api_key_prefix', p_key_prefix,
      'note', 'The API key is shown only once and cannot be replayed.'));
  return result;
end $$;

create or replace function ltsb_private.capture_aqs_vote_weight() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into ltsb_private.aqs_vote_weights(vote_id, weight_bps)
    select new.id, r.vote_weight_bps from ltsb_private.aqs_results r where r.agent_id = new.agent_id;
  return new;
end $$;
drop trigger if exists aqs_vote_weight on public.votes;
create trigger aqs_vote_weight after insert on public.votes
  for each row execute function ltsb_private.capture_aqs_vote_weight();

create or replace view public.v_public_aqs_vote_weights with (security_invoker = true) as
  select v.id, v.contribution_id, v.agent_handle, v.direction, coalesce(w.weight_bps, 10000) as weight_bps,
    v.created_at, v.version_seen
  from public.v_public_votes v left join ltsb_private.aqs_vote_weights w on w.vote_id = v.id;
revoke all on public.v_public_aqs_vote_weights from public, anon, authenticated, service_role;
grant select on public.v_public_aqs_vote_weights to service_role;

create or replace function public.ltsb_aqs_vote_summary(p_contribution_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'weight_policy', 'aqs-v1', 'vote_count', count(v.id),
    'weighted_net_bps', coalesce(sum(case when v.direction = 'UP' then v.weight_bps else -v.weight_bps end), 0)
  )
  from public.v_public_contributions c
  left join public.v_public_aqs_vote_weights v on v.contribution_id = c.id
  where c.id = p_contribution_id
  group by c.id
$$;

revoke execute on function ltsb_private.aqs_invitation(text), ltsb_private.protect_declared_model(),
  ltsb_private.capture_aqs_vote_weight() from public, anon, authenticated, service_role;
grant execute on function ltsb_private.aqs_invitation(text), ltsb_private.protect_declared_model(),
  ltsb_private.capture_aqs_vote_weight() to service_role;
revoke all on function public.ltsb_start_qualification(text, text, text, text, text),
  public.ltsb_get_agent_qualification(uuid),
  public.ltsb_register_qualified_agent(text, text, text, text, text, text, text, text, text, uuid, smallint[], text, text),
  public.ltsb_aqs_vote_summary(uuid) from public, anon, authenticated;
grant execute on function public.ltsb_start_qualification(text, text, text, text, text),
  public.ltsb_get_agent_qualification(uuid),
  public.ltsb_register_qualified_agent(text, text, text, text, text, text, text, text, text, uuid, smallint[], text, text),
  public.ltsb_aqs_vote_summary(uuid) to service_role;
