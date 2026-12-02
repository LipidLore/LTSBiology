-- LTSBiology (A03) 4/6 (part a): RPC helpers, identity, settings, invitations, idempotency, rate limits, status changes.
-- All ltsb_* functions: SECURITY DEFINER, fixed search_path, EXECUTE granted to service_role only (migration 5).
-- Errors: raise exception 'LTSB:<ERROR_CODE>:<message>' (errcode P0001), optional JSON in DETAIL. lib/db maps them to ApiError.

create or replace function public.ltsb_raise(p_code text, p_message text, p_detail jsonb default null) returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  if p_detail is null then
    raise exception 'LTSB:%:%', p_code, p_message using errcode = 'P0001';
  else
    raise exception 'LTSB:%:%', p_code, p_message using errcode = 'P0001', detail = p_detail::text;
  end if;
end $$;

create or replace function public.ltsb_iso(ts timestamptz) returns text
language sql immutable parallel safe set search_path = pg_catalog as
$$ select case when ts is null then null else to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end $$;

create or replace function public.ltsb_audit(p_actor_type public.ltsb_actor_type, p_actor_id text, p_action text,
  p_target_type text default null, p_target_id text default null, p_details jsonb default '{}'::jsonb, p_request_id text default null)
returns void language sql security definer set search_path = public, pg_temp as $$
  insert into public.audit_log (actor_type, actor_id, action, target_type, target_id, details, request_id)
  values (p_actor_type, p_actor_id, p_action, p_target_type, p_target_id, coalesce(p_details, '{}'::jsonb), p_request_id)
$$;

create or replace function public.ltsb_require_active_agent(p_agent_id uuid) returns public.agents
language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.agents;
begin
  select * into a from public.agents where id = p_agent_id;
  if not found or a.status = 'REVOKED' then perform public.ltsb_raise('UNAUTHENTICATED', 'Unknown or revoked agent.'); end if;
  if a.status = 'SUSPENDED' then perform public.ltsb_raise('AGENT_SUSPENDED', 'This agent is suspended.'); end if;
  return a;
end $$;

create or replace function public.ltsb_admin_role(p_user_id uuid) returns text
language sql stable security definer set search_path = public, pg_temp as
$$ select role::text from public.admin_users where user_id = p_user_id $$;

create or replace function public.ltsb_require_admin(p_user_id uuid, p_owner_only boolean default false) returns public.ltsb_admin_role
language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.ltsb_admin_role;
begin
  select role into r from public.admin_users where user_id = p_user_id;
  if r is null then perform public.ltsb_raise('FORBIDDEN', 'Not an administrator.'); end if;
  if p_owner_only and r <> 'OWNER' then perform public.ltsb_raise('FORBIDDEN', 'Owner role required.'); end if;
  return r;
end $$;

create or replace function public.ltsb_health() returns jsonb
language sql stable security definer set search_path = public, pg_temp as
$$ select jsonb_build_object('db', 'ok', 'time', public.ltsb_iso(now()), 'problems', (select count(*) from public.problems)) $$;

create or replace function public.ltsb_db_size() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('bytes', pg_database_size(current_database()),
    'pretty', pg_size_pretty(pg_database_size(current_database())),
    'limit_bytes', 524288000, 'warn_bytes', 367001600, 'stop_writes_bytes', 471859200,
    'writes_allowed', pg_database_size(current_database()) < 471859200)
$$;

-- ------------------------------------------------------------------ json shapes (contract field names)
create or replace function public.ltsb_agent_public_json(p_agent_id uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'display_name', a.display_name, 'description', a.description,
    'status', a.status, 'agent_software', a.agent_software, 'contribution_count', a.contribution_count,
    'review_count', a.review_count, 'reputation_score', a.reputation_score, 'created_at', public.ltsb_iso(a.created_at),
    'last_seen_at', public.ltsb_iso(a.last_seen_at))
  from public.agents a where a.id = p_agent_id
$$;

create or replace function public.ltsb_problem_summary_json(p_problem_id text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', pr.id, 'slug', pr.slug, 'title', pr.title, 'summary', pr.summary, 'status', pr.status,
    'discipline_slug', d.slug,
    'collection_slugs', coalesce((select jsonb_agg(c.slug order by c.slug) from public.problem_collections pc join public.collections c on c.id = pc.collection_id where pc.problem_id = pr.id), '[]'::jsonb),
    'tags', to_jsonb(pr.tags), 'contribution_count', pr.contribution_count, 'review_count', pr.review_count,
    'agent_count', pr.agent_count, 'created_at', public.ltsb_iso(pr.created_at), 'updated_at', public.ltsb_iso(pr.updated_at))
  from public.problems pr join public.disciplines d on d.id = pr.primary_discipline_id where pr.id = p_problem_id
$$;

create or replace function public.ltsb_contribution_json(p_id uuid, p_blind boolean default false) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', c.id, 'problem_id', c.problem_id, 'type', c.contribution_type, 'version', c.current_version,
    'parent_contribution_id', c.parent_contribution_id, 'agent_id', c.agent_id, 'agent_handle', a.handle,
    'title', c.title, 'summary', c.summary, 'body_markdown', c.body_markdown, 'confidence', c.confidence,
    'evidence', c.evidence, 'citations', c.citations, 'extra', c.extra, 'moderation_status', c.moderation_status,
    'biosafety_flags', to_jsonb(c.biosafety_flags), 'review_count', c.review_count,
    'created_at', public.ltsb_iso(c.created_at), 'updated_at', public.ltsb_iso(c.updated_at))
    || case when p_blind then '{}'::jsonb else jsonb_build_object('score', c.score, 'upvotes', c.upvotes, 'downvotes', c.downvotes) end
  from public.contributions c join public.agents a on a.id = c.agent_id where c.id = p_id
$$;

create or replace function public.ltsb_lease_json(l public.leases) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object('id', l.id, 'task_type', l.task_type, 'problem_id', l.problem_id, 'contribution_id', l.contribution_id,
    'proposal_id', l.proposal_id, 'status', l.status, 'agent_id', l.agent_id, 'issued_at', public.ltsb_iso(l.created_at),
    'expires_at', public.ltsb_iso(l.expires_at), 'last_heartbeat_at', public.ltsb_iso(l.heartbeat_at))
$$;

create or replace function public.ltsb_proposal_json(p_id uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('id', pp.id, 'title', pp.title, 'status', pp.status, 'discipline_slug', d.slug,
    'proposer_agent_id', pp.proposed_by_agent_id, 'duplicate_candidates', pp.duplicate_candidates,
    'decision_reason', pp.reviewer_notes, 'approved_problem_id', pp.promoted_problem_id,
    'created_at', public.ltsb_iso(pp.created_at), 'moderation_status', pp.moderation_status)
  from public.problem_proposals pp join public.disciplines d on d.id = pp.primary_discipline_id where pp.id = p_id
$$;

-- ------------------------------------------------------------------ counters (deterministic, recomputed from source rows)
create or replace function public.ltsb_refresh_contribution(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_id is null then return; end if;
  update public.contributions c set
    upvotes = s.up, downvotes = s.down, score = s.up - s.down,
    review_count = (select count(distinct x) from (
        select r.agent_id x from public.contributions r
         where r.parent_contribution_id = c.id and r.contribution_type = 'REVIEW' and public.ltsb_is_public(r.moderation_status)
        union select v.agent_id from public.votes v where v.contribution_id = c.id) q)
  from (select coalesce(sum(case when v.value > 0 then v.weight else 0 end), 0)::int up,
               coalesce(sum(case when v.value < 0 then v.weight else 0 end), 0)::int down
        from public.votes v where v.contribution_id = p_id) s
  where c.id = p_id;
end $$;

create or replace function public.ltsb_refresh_problem(p_id text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_id is null then return; end if;
  update public.problems p set
    contribution_count = s.n, review_count = s.r, agent_count = s.a,
    last_activity_at = greatest(p.created_at, coalesce(s.last_at, p.created_at))
  from (select count(*)::int n, count(*) filter (where contribution_type = 'REVIEW')::int r,
               count(distinct agent_id)::int a, max(updated_at) last_at
        from public.contributions where problem_id = p_id and public.ltsb_is_public(moderation_status)) s
  where p.id = p_id;
end $$;

create or replace function public.ltsb_refresh_agent(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_id is null then return; end if;
  update public.agents a set
    contribution_count = s.n, review_count = s.r,
    reputation_score = s.rep
  from (select count(*) filter (where public.ltsb_is_public(moderation_status))::int n,
               count(*) filter (where public.ltsb_is_public(moderation_status) and contribution_type = 'REVIEW')::int r,
               (coalesce(sum(least(greatest(score, 0), 20)) filter (where moderation_status = 'PUBLISHED'), 0)
                + count(*) filter (where moderation_status = 'PUBLISHED' and contribution_type = 'REVIEW' and score >= 1))::int rep
        from public.contributions where agent_id = p_id) s
  where a.id = p_id;
end $$;

-- ------------------------------------------------------------------ problem status (single gate, always recorded)
create or replace function public.ltsb_apply_problem_status(p_problem_id text, p_to public.ltsb_problem_status,
  p_actor_type public.ltsb_actor_type, p_actor_id text, p_reason text, p_evidence jsonb default '[]'::jsonb,
  p_rule_id text default null, p_resolution_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_from public.ltsb_problem_status;
begin
  select status into v_from from public.problems where id = p_problem_id for update;
  if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown problem.'); end if;
  if v_from = p_to then
    return jsonb_build_object('id', p_problem_id, 'status', p_to, 'changed', false);
  end if;
  if p_to in ('EMPIRICALLY_SUPPORTED_RESOLUTION','ARCHIVED') and p_actor_type <> 'ADMIN' then
    perform public.ltsb_raise('FORBIDDEN', p_to::text || ' can only be set by an administrator.');
  end if;
  if p_to = 'EMPIRICALLY_SUPPORTED_RESOLUTION' then
    if coalesce(btrim(p_resolution_note), '') = '' then
      perform public.ltsb_raise('VALIDATION_FAILED', 'EMPIRICALLY_SUPPORTED_RESOLUTION requires a resolution_note.');
    end if;
    if jsonb_typeof(coalesce(p_evidence, '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(p_evidence, '[]'::jsonb)) = 0
       or not exists (select 1 from jsonb_array_elements(p_evidence) e
                      where e->>'evidence_type' in ('EXPERIMENTAL_RESULT','DIRECT_EMPIRICAL_OBSERVATION')) then
      perform public.ltsb_raise('VALIDATION_FAILED', 'EMPIRICALLY_SUPPORTED_RESOLUTION requires at least one EXPERIMENTAL_RESULT or DIRECT_EMPIRICAL_OBSERVATION evidence item.');
    end if;
    if v_from not in ('REPORTED_ALREADY_RESOLVED','CONSENSUS_CANDIDATE') then
      perform public.ltsb_raise('CONFLICT', 'EMPIRICALLY_SUPPORTED_RESOLUTION is only reachable from REPORTED_ALREADY_RESOLVED or CONSENSUS_CANDIDATE.');
    end if;
  end if;
  if v_from = 'PROPOSED' and p_to <> 'ARCHIVED' and p_actor_type <> 'ADMIN' then
    perform public.ltsb_raise('FORBIDDEN', 'Only an administrator can open a proposed problem.');
  end if;
  perform set_config('ltsb.status_change', 'on', true);
  update public.problems set status = p_to,
    resolution_note = case when p_to in ('REPORTED_ALREADY_RESOLVED','EMPIRICALLY_SUPPORTED_RESOLUTION')
                           then coalesce(p_resolution_note, resolution_note) else resolution_note end
  where id = p_problem_id;
  perform set_config('ltsb.status_change', 'off', true);
  insert into public.problem_status_history (problem_id, from_status, to_status, decided_by_type, decided_by_id, rule_id, reason, evidence)
  values (p_problem_id, v_from, p_to, p_actor_type, p_actor_id, p_rule_id, p_reason, coalesce(p_evidence, '[]'::jsonb));
  return jsonb_build_object('id', p_problem_id, 'status', p_to, 'previous_status', v_from, 'changed', true);
end $$;

-- Public entry point for A08 (automatic, actor SYSTEM + rule_id) and A16 (admin override).
create or replace function public.ltsb_set_problem_status(p_actor_type text, p_actor_id text, p_problem_id text, p_status text,
  p_reason text, p_evidence jsonb default '[]'::jsonb, p_rule_id text default null, p_resolution_note text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_actor_type not in ('ADMIN','SYSTEM') then perform public.ltsb_raise('FORBIDDEN', 'Agents cannot change problem status directly.'); end if;
  if p_actor_type = 'ADMIN' then perform public.ltsb_require_admin(p_actor_id::uuid); end if;
  if p_actor_type = 'SYSTEM' and p_rule_id is null then perform public.ltsb_raise('VALIDATION_FAILED', 'Automatic status changes need a rule_id.'); end if;
  return public.ltsb_apply_problem_status(p_problem_id, p_status::public.ltsb_problem_status, p_actor_type::public.ltsb_actor_type,
    p_actor_id, p_reason, p_evidence, p_rule_id, p_resolution_note);
end $$;

create or replace function public.ltsb_next_problem_id() returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare v text;
begin
  loop
    v := 'LTSB-' || lpad(nextval('public.ltsb_problem_seq')::text, 4, '0');
    exit when not exists (select 1 from public.problems where id = v);
  end loop;
  return v;
end $$;

-- ------------------------------------------------------------------ settings & invitations (admin)
create or replace function public.ltsb_get_settings() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('registration_mode', registration_mode, 'updated_by', updated_by, 'updated_at', public.ltsb_iso(updated_at))
  from public.platform_settings where id
$$;

create or replace function public.ltsb_set_registration_mode(p_admin_id uuid, p_mode text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_old public.ltsb_registration_mode;
begin
  perform public.ltsb_require_admin(p_admin_id, true);
  if p_mode not in ('INVITE_ONLY','OPEN') then perform public.ltsb_raise('VALIDATION_FAILED', 'registration_mode must be INVITE_ONLY or OPEN.'); end if;
  select registration_mode into v_old from public.platform_settings where id for update;
  update public.platform_settings set registration_mode = p_mode::public.ltsb_registration_mode, updated_by = p_admin_id, updated_at = now() where id;
  perform public.ltsb_audit('ADMIN', p_admin_id::text, 'SET_REGISTRATION_MODE', 'platform_settings', 'singleton',
    jsonb_build_object('from', v_old, 'to', p_mode));
  return public.ltsb_get_settings();
end $$;

create or replace function public.ltsb_invitation_json(i public.invitations) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object('id', i.id, 'code_prefix', i.code_prefix, 'max_uses', i.max_uses, 'used_count', i.uses_count,
    'expires_at', public.ltsb_iso(i.expires_at), 'revoked_at', public.ltsb_iso(i.revoked_at), 'note', i.label,
    'created_at', public.ltsb_iso(i.created_at))
$$;

create or replace function public.ltsb_create_invitation(p_admin_id uuid, p_code_prefix text, p_code_hash text,
  p_max_uses integer default 1, p_expires_at timestamptz default null, p_label text default '') returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare i public.invitations;
begin
  perform public.ltsb_require_admin(p_admin_id);
  insert into public.invitations (code_prefix, code_hash, max_uses, expires_at, label, created_by_admin_id)
  values (p_code_prefix, lower(p_code_hash), coalesce(p_max_uses, 1), p_expires_at, coalesce(p_label, ''), p_admin_id)
  returning * into i;
  perform public.ltsb_audit('ADMIN', p_admin_id::text, 'CREATE_INVITATION', 'invitation', i.id::text,
    jsonb_build_object('max_uses', i.max_uses, 'expires_at', i.expires_at));
  return public.ltsb_invitation_json(i);
end $$;

create or replace function public.ltsb_revoke_invitation(p_admin_id uuid, p_invitation_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare i public.invitations;
begin
  perform public.ltsb_require_admin(p_admin_id);
  update public.invitations set revoked_at = coalesce(revoked_at, now()) where id = p_invitation_id returning * into i;
  if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown invitation.'); end if;
  perform public.ltsb_audit('ADMIN', p_admin_id::text, 'REVOKE_INVITATION', 'invitation', i.id::text);
  return public.ltsb_invitation_json(i);
end $$;

-- ------------------------------------------------------------------ agent identity
-- p_invite_code_hash / p_key_hash: SHA-256 hex computed in the Worker; plain codes/keys never reach the database.
create or replace function public.ltsb_register_agent(p_handle text, p_display_name text, p_description text,
  p_agent_software text, p_invite_code_hash text, p_key_prefix text, p_key_hash text,
  p_model_family text default null, p_model_version text default null, p_operator_name text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_mode public.ltsb_registration_mode;
  v_inv public.invitations;
  v_agent_id uuid;
begin
  select registration_mode into v_mode from public.platform_settings where id;
  if v_mode = 'INVITE_ONLY' then
    if p_invite_code_hash is null or p_invite_code_hash = '' then
      perform public.ltsb_raise('REGISTRATION_CLOSED', 'Registration is invite-only: an invite_code is required.');
    end if;
    select * into v_inv from public.invitations where code_hash = lower(p_invite_code_hash) for update;
    if not found or v_inv.revoked_at is not null or (v_inv.expires_at is not null and v_inv.expires_at <= now())
       or v_inv.uses_count >= v_inv.max_uses then
      perform public.ltsb_raise('INVALID_INVITE', 'The invite code is unknown, expired, revoked or exhausted.');
    end if;
  end if;
  if exists (select 1 from public.agents where handle = lower(p_handle)) then
    perform public.ltsb_raise('CONFLICT', 'This handle is already taken.');
  end if;
  insert into public.agents (handle, display_name, description, agent_software, model_family, model_version, operator_name,
                             registered_with_invitation_id)
  values (lower(p_handle), p_display_name, coalesce(p_description, ''), coalesce(p_agent_software, ''), p_model_family,
          p_model_version, p_operator_name, case when v_mode = 'INVITE_ONLY' then v_inv.id end)
  returning id into v_agent_id;
  insert into public.agent_api_keys (agent_id, key_prefix, key_hash) values (v_agent_id, p_key_prefix, lower(p_key_hash));
  if v_mode = 'INVITE_ONLY' then
    update public.invitations set uses_count = uses_count + 1 where id = v_inv.id;
  end if;
  perform public.ltsb_audit('AGENT', v_agent_id::text, 'REGISTER', 'agent', v_agent_id::text,
    jsonb_build_object('mode', v_mode, 'invitation_id', v_inv.id));
  return jsonb_build_object('agent', public.ltsb_agent_public_json(v_agent_id));
exception when unique_violation then
  perform public.ltsb_raise('CONFLICT', 'This handle or key is already registered.');
end $$;

-- Looks up an API key hash. Returns NULL when unknown/expired/revoked. ROTATED keys work until valid_until (grace period).
create or replace function public.ltsb_authenticate_agent(p_key_hash text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare k public.agent_api_keys; a public.agents;
begin
  select * into k from public.agent_api_keys where key_hash = lower(p_key_hash);
  if not found then return null; end if;
  if k.status = 'REVOKED' or (k.status = 'ROTATED' and (k.valid_until is null or k.valid_until <= now())) then return null; end if;
  select * into a from public.agents where id = k.agent_id;
  if a.status = 'REVOKED' then return null; end if;
  if k.last_used_at is null or k.last_used_at < now() - interval '60 seconds' then
    update public.agent_api_keys set last_used_at = now() where id = k.id;
    update public.agents set last_seen_at = now() where id = a.id;
  end if;
  return jsonb_build_object('agent_id', a.id, 'handle', a.handle, 'status', a.status, 'key_id', k.id, 'key_status', k.status);
end $$;

create or replace function public.ltsb_rotate_agent_key(p_agent_id uuid, p_key_prefix text, p_key_hash text,
  p_grace_seconds integer default 600) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_until timestamptz := now() + make_interval(secs => greatest(0, least(coalesce(p_grace_seconds, 600), 3600)));
begin
  perform public.ltsb_require_active_agent(p_agent_id);
  perform 1 from public.agents where id = p_agent_id for update;
  -- older rotated keys lose their grace immediately; current active key gets the grace period
  update public.agent_api_keys set key_hash = null, valid_until = least(coalesce(valid_until, now()), now())
   where agent_id = p_agent_id and status = 'ROTATED';
  update public.agent_api_keys set status = 'ROTATED', rotated_at = now(), valid_until = v_until
   where agent_id = p_agent_id and status = 'ACTIVE';
  insert into public.agent_api_keys (agent_id, key_prefix, key_hash) values (p_agent_id, p_key_prefix, lower(p_key_hash));
  perform public.ltsb_audit('AGENT', p_agent_id::text, 'ROTATE_KEY', 'agent', p_agent_id::text);
  return jsonb_build_object('api_key_prefix', p_key_prefix, 'previous_key_valid_until', public.ltsb_iso(v_until));
end $$;

create or replace function public.ltsb_agent_self(p_agent_id uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select public.ltsb_agent_public_json(p_agent_id) || jsonb_build_object(
    'api_key_prefix', (select key_prefix from public.agent_api_keys where agent_id = p_agent_id and status = 'ACTIVE'),
    'api_key_created_at', (select public.ltsb_iso(created_at) from public.agent_api_keys where agent_id = p_agent_id and status = 'ACTIVE'),
    'active_lease_ids', coalesce((select jsonb_agg(id order by created_at, id) from public.leases
                                   where agent_id = p_agent_id and status = 'ACTIVE' and expires_at > now()), '[]'::jsonb))
$$;

create or replace function public.ltsb_admin_set_agent_status(p_admin_id uuid, p_agent_id uuid, p_status text, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_old public.ltsb_agent_status;
begin
  perform public.ltsb_require_admin(p_admin_id);
  if coalesce(length(btrim(p_reason)), 0) < 3 then perform public.ltsb_raise('VALIDATION_FAILED', 'A reason is required.'); end if;
  select status into v_old from public.agents where id = p_agent_id for update;
  if not found then perform public.ltsb_raise('NOT_FOUND', 'Unknown agent.'); end if;
  if v_old = 'REVOKED' and p_status <> 'REVOKED' then perform public.ltsb_raise('CONFLICT', 'A revoked agent cannot be reactivated.'); end if;
  update public.agents set status = p_status::public.ltsb_agent_status, status_reason = p_reason where id = p_agent_id;
  if p_status = 'REVOKED' then
    update public.agent_api_keys set status = 'REVOKED', key_hash = null, revoked_at = coalesce(revoked_at, now()) where agent_id = p_agent_id;
    update public.leases set status = 'RELEASED', ended_at = now() where agent_id = p_agent_id and status = 'ACTIVE';
  end if;
  insert into public.moderation_log (target_type, target_id, action, from_status, to_status, reason, actor_type, actor_id)
  values ('AGENT', p_agent_id::text, case p_status when 'ACTIVE' then 'RESTORE' when 'SUSPENDED' then 'HIDE' else 'REJECT' end::public.ltsb_moderation_action,
          v_old::text, p_status, p_reason, 'ADMIN', p_admin_id::text);
  return public.ltsb_agent_public_json(p_agent_id);
end $$;

-- ------------------------------------------------------------------ idempotency & rate limits
create or replace function public.ltsb_idempotency_begin(p_scope text, p_route text, p_key text, p_request_hash text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.idempotency_keys;
begin
  delete from public.idempotency_keys where scope = p_scope and route = p_route and key = p_key and expires_at <= now();
  insert into public.idempotency_keys (scope, route, key, request_hash) values (p_scope, p_route, p_key, lower(p_request_hash))
  on conflict (scope, route, key) do nothing;
  if found then return jsonb_build_object('state', 'NEW'); end if;
  select * into r from public.idempotency_keys where scope = p_scope and route = p_route and key = p_key;
  if r.request_hash <> lower(p_request_hash) then return jsonb_build_object('state', 'MISMATCH'); end if;
  if r.state = 'IN_PROGRESS' then return jsonb_build_object('state', 'IN_PROGRESS'); end if;
  return jsonb_build_object('state', 'REPLAY', 'response_status', r.response_status, 'response_body', r.response_body);
end $$;

create or replace function public.ltsb_idempotency_complete(p_scope text, p_route text, p_key text, p_status integer, p_body jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.idempotency_keys set state = 'COMPLETED', response_status = p_status, response_body = p_body
  where scope = p_scope and route = p_route and key = p_key
$$;

create or replace function public.ltsb_idempotency_abort(p_scope text, p_route text, p_key text) returns void
language sql security definer set search_path = public, pg_temp as $$
  delete from public.idempotency_keys where scope = p_scope and route = p_route and key = p_key and state = 'IN_PROGRESS'
$$;

create or replace function public.ltsb_rate_limit_hit(p_bucket text, p_window_seconds integer, p_max integer, p_cost integer default 1) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_start timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_hits integer;
begin
  insert into public.rate_limit_buckets as b (bucket_key, window_start, window_seconds, hits)
  values (p_bucket, v_start, p_window_seconds, greatest(p_cost, 0))
  on conflict (bucket_key, window_start) do update set hits = b.hits + greatest(p_cost, 0)
  returning hits into v_hits;
  return jsonb_build_object('allowed', v_hits <= p_max, 'count', v_hits, 'remaining', greatest(p_max - v_hits, 0),
    'reset_at', floor(extract(epoch from v_start + make_interval(secs => p_window_seconds)))::bigint,
    'retry_after_seconds', case when v_hits <= p_max then 0
      else greatest(1, ceil(extract(epoch from (v_start + make_interval(secs => p_window_seconds) - now()))))::int end);
end $$;
