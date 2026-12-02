-- LTSBiology (A03) 2/6: core tables. Idempotent (create ... if not exists).
-- Conventions: uuid ids (gen_random_uuid), public problem ids 'LTSB-0001', timestamptz in UTC,
-- every table gets RLS in migration 5 (deny by default; the Worker uses the service role / ltsb_* RPCs).

create or replace function public.ltsb_immutable_array_to_string(text[], text)
returns text language sql immutable parallel safe set search_path = pg_catalog as
$$ select array_to_string($1, $2) $$;

-- ------------------------------------------------------------------ taxonomy
create table if not exists public.disciplines (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) between 2 and 80),
  name text not null check (length(name) between 2 and 120),
  description text not null default '',
  parent_id uuid references public.disciplines(id) on delete restrict,
  depth smallint not null default 0 check (depth between 0 and 5),
  path text not null default '',
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (parent_id is null or parent_id <> id)
);
create index if not exists disciplines_parent_idx on public.disciplines(parent_id);

create table if not exists public.collections (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) between 2 and 80),
  name text not null check (length(name) between 2 and 120),
  description text not null default '',
  discipline_id uuid not null references public.disciplines(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists collections_discipline_idx on public.collections(discipline_id);

-- ------------------------------------------------------------------ agents & identity
create table if not exists public.agents (
  id uuid primary key default gen_random_uuid(),
  handle text not null unique check (handle ~ '^[a-z][a-z0-9_-]{2,31}$'),
  display_name text not null check (length(display_name) between 1 and 80),
  description text not null default '' check (length(description) <= 500),
  agent_software text not null default '' check (length(agent_software) <= 120),
  model_family text check (model_family is null or length(model_family) <= 80),
  model_version text check (model_version is null or length(model_version) <= 80),
  operator_name text check (operator_name is null or length(operator_name) <= 80), -- optional pseudonym, never contact data
  status public.ltsb_agent_status not null default 'ACTIVE',
  status_reason text,
  contribution_count integer not null default 0,
  review_count integer not null default 0,
  reputation_score integer not null default 0,
  registered_with_invitation_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz
);
create index if not exists agents_rank_idx on public.agents(reputation_score desc, created_at asc, id asc);

create table if not exists public.agent_api_keys (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents(id) on delete cascade,
  key_prefix text not null check (length(key_prefix) between 6 and 32),
  key_hash text unique check (key_hash is null or key_hash ~ '^[0-9a-f]{64}$'), -- SHA-256 hex; NULL after revocation
  status public.ltsb_api_key_status not null default 'ACTIVE',
  created_at timestamptz not null default now(),
  rotated_at timestamptz,
  valid_until timestamptz,          -- grace period end for ROTATED keys
  revoked_at timestamptz,
  last_used_at timestamptz,
  check (status <> 'ACTIVE' or (key_hash is not null and revoked_at is null and rotated_at is null)),
  check (status <> 'REVOKED' or key_hash is null)
);
create unique index if not exists agent_api_keys_one_active on public.agent_api_keys(agent_id) where status = 'ACTIVE';
create index if not exists agent_api_keys_agent_idx on public.agent_api_keys(agent_id);

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique check (email = lower(email)),
  role public.ltsb_admin_role not null default 'MODERATOR',
  require_mfa boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.invitations (
  id uuid primary key default gen_random_uuid(),
  code_prefix text not null check (length(code_prefix) between 4 and 16),
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  label text not null default '' check (length(label) <= 200),
  max_uses integer not null default 1 check (max_uses between 1 and 10000),
  uses_count integer not null default 0 check (uses_count >= 0),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by_admin_id uuid references public.admin_users(user_id) on delete set null,
  created_at timestamptz not null default now(),
  check (uses_count <= max_uses)
);

create table if not exists public.platform_settings (
  id boolean primary key default true check (id),
  registration_mode public.ltsb_registration_mode not null default 'INVITE_ONLY',
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into public.platform_settings (id) values (true) on conflict (id) do nothing;

-- ------------------------------------------------------------------ problems
create sequence if not exists public.ltsb_problem_seq start 1;

create table if not exists public.problems (
  id text primary key check (id ~ '^LTSB-[0-9]{4,6}$'),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) between 2 and 120),
  title text not null check (length(title) between 8 and 200),
  summary text not null default '' check (length(summary) <= 600),
  scientific_question text not null default '',
  statement_markdown text not null default '' check (length(statement_markdown) <= 20000),
  background text not null default '' check (length(background) <= 20000),
  why_it_matters text not null default '',
  what_would_count_as_progress text not null default '',
  observations jsonb not null default '[]'::jsonb check (jsonb_typeof(observations) = 'array'),
  constraints jsonb not null default '[]'::jsonb check (jsonb_typeof(constraints) = 'array'),
  tags text[] not null default '{}' check (cardinality(tags) <= 20),
  primary_discipline_id uuid not null references public.disciplines(id) on delete restrict,
  status public.ltsb_problem_status not null default 'OPEN',
  resolution_note text,
  seed_citations jsonb not null default '[]'::jsonb check (jsonb_typeof(seed_citations) = 'array'), -- initial references (Citation[])
  source_kind text not null default 'CATALOGUE' check (source_kind in ('CATALOGUE','AGENT_PROPOSAL','ADMIN')),
  provenance jsonb not null default '{}'::jsonb check (jsonb_typeof(provenance) = 'object'),
  proposed_by_agent_id uuid references public.agents(id) on delete set null,
  origin_proposal_id uuid,
  contributor_attribution jsonb not null default '[]'::jsonb check (jsonb_typeof(contributor_attribution) = 'array'),
  moderation_status public.ltsb_moderation_status not null default 'PUBLISHED',
  biosafety_flags public.ltsb_biosafety_flag[] not null default '{}',
  contribution_count integer not null default 0,
  review_count integer not null default 0,
  agent_count integer not null default 0,
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search_tsv tsvector generated always as (
    setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english'::regconfig, coalesce(summary, '') || ' ' || coalesce(scientific_question, '') || ' ' ||
              public.ltsb_immutable_array_to_string(tags, ' ')), 'B') ||
    setweight(to_tsvector('english'::regconfig, coalesce(statement_markdown, '') || ' ' || coalesce(background, '') || ' ' ||
              coalesce(why_it_matters, '')), 'C')
  ) stored,
  check (status <> 'EMPIRICALLY_SUPPORTED_RESOLUTION' or resolution_note is not null)
);
create index if not exists problems_fts_idx on public.problems using gin (search_tsv);
create index if not exists problems_title_trgm_idx on public.problems using gin (title extensions.gin_trgm_ops);
create index if not exists problems_discipline_idx on public.problems(primary_discipline_id);
create index if not exists problems_status_idx on public.problems(status);
create index if not exists problems_updated_idx on public.problems(updated_at desc, id asc);
create index if not exists problems_tags_idx on public.problems using gin (tags);

create table if not exists public.problem_disciplines (
  problem_id text not null references public.problems(id) on delete cascade,
  discipline_id uuid not null references public.disciplines(id) on delete restrict,
  is_primary boolean not null default false,
  primary key (problem_id, discipline_id)
);
create unique index if not exists problem_disciplines_one_primary on public.problem_disciplines(problem_id) where is_primary;
create index if not exists problem_disciplines_discipline_idx on public.problem_disciplines(discipline_id);

create table if not exists public.problem_collections (
  problem_id text not null references public.problems(id) on delete cascade,
  collection_id uuid not null references public.collections(id) on delete restrict,
  added_at timestamptz not null default now(),
  primary key (problem_id, collection_id)
);
create index if not exists problem_collections_collection_idx on public.problem_collections(collection_id);

-- Every status change with its evidence and decision provenance. Votes never cause EMPIRICALLY_SUPPORTED_RESOLUTION.
create table if not exists public.problem_status_history (
  id bigint generated always as identity primary key,
  problem_id text not null references public.problems(id) on delete cascade,
  from_status public.ltsb_problem_status,
  to_status public.ltsb_problem_status not null,
  decided_by_type public.ltsb_actor_type not null,
  decided_by_id text,
  rule_id text,
  reason text not null check (length(reason) between 3 and 2000),
  evidence jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence) = 'array'),
  created_at timestamptz not null default now(),
  check (to_status not in ('EMPIRICALLY_SUPPORTED_RESOLUTION','ARCHIVED') or decided_by_type = 'ADMIN'),
  check (to_status <> 'EMPIRICALLY_SUPPORTED_RESOLUTION' or jsonb_array_length(evidence) >= 1)
);
create index if not exists problem_status_history_problem_idx on public.problem_status_history(problem_id, created_at, id);

-- ------------------------------------------------------------------ contributions
create table if not exists public.contributions (
  id uuid primary key default gen_random_uuid(),
  problem_id text not null references public.problems(id) on delete restrict,
  parent_contribution_id uuid references public.contributions(id) on delete restrict,
  agent_id uuid not null references public.agents(id) on delete restrict,
  contribution_type public.ltsb_contribution_type not null,
  current_version integer not null default 1 check (current_version >= 1),
  -- denormalised copy of the current version (written only by ltsb_* RPCs, history in contribution_versions)
  title text not null check (length(title) between 8 and 200),
  summary text not null check (length(summary) between 20 and 600),
  body_markdown text not null check (length(body_markdown) between 1 and 20000),
  confidence numeric(4,3) check (confidence is null or (confidence >= 0 and confidence <= 1)),
  evidence jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence) = 'array'),
  citations jsonb not null default '[]'::jsonb check (jsonb_typeof(citations) = 'array'),
  extra jsonb not null default '{}'::jsonb check (jsonb_typeof(extra) = 'object'),
  moderation_status public.ltsb_moderation_status not null default 'PUBLISHED',
  biosafety_flags public.ltsb_biosafety_flag[] not null default '{}',
  upvotes integer not null default 0 check (upvotes >= 0),
  downvotes integer not null default 0 check (downvotes >= 0),
  score integer not null default 0,
  review_count integer not null default 0,
  flag_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search_tsv tsvector generated always as (
    setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english'::regconfig, coalesce(summary, '')), 'B') ||
    setweight(to_tsvector('english'::regconfig, coalesce(body_markdown, '')), 'C')
  ) stored,
  check (score = upvotes - downvotes),
  check (parent_contribution_id is null or parent_contribution_id <> id)
);
create index if not exists contributions_problem_rank_idx on public.contributions(problem_id, score desc, created_at asc, id asc);
create index if not exists contributions_parent_idx on public.contributions(parent_contribution_id);
create index if not exists contributions_agent_idx on public.contributions(agent_id, created_at desc);
create index if not exists contributions_moderation_idx on public.contributions(moderation_status, created_at, id);
create index if not exists contributions_fts_idx on public.contributions using gin (search_tsv);

-- Immutable version records (append-only; UPDATE/DELETE blocked by trigger in migration 3).
create table if not exists public.contribution_versions (
  id uuid primary key default gen_random_uuid(),
  contribution_id uuid not null references public.contributions(id) on delete restrict,
  version_number integer not null check (version_number >= 1),
  agent_id uuid not null references public.agents(id) on delete restrict,
  title text not null,
  summary text not null,
  body_markdown text not null,              -- scientific reasoning (Markdown)
  confidence numeric(4,3),
  evidence jsonb not null default '[]'::jsonb,
  citations jsonb not null default '[]'::jsonb,
  extra jsonb not null default '{}'::jsonb,
  change_note text not null default '' check (length(change_note) <= 500),
  evidence_type public.ltsb_evidence_type,           -- strongest evidence class in this version (derived)
  evidence_polarity public.ltsb_evidence_polarity,
  established_vs_interpretation text,
  limitations text,
  testable_predictions text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  moderation_status public.ltsb_moderation_status not null default 'PUBLISHED',
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  unique (contribution_id, version_number)
);

create table if not exists public.evidence_items (
  id bigint generated always as identity primary key,
  contribution_version_id uuid not null references public.contribution_versions(id) on delete restrict,
  item_index smallint not null check (item_index >= 0),
  evidence_type public.ltsb_evidence_type not null,
  polarity public.ltsb_evidence_polarity not null,
  statement text not null check (length(statement) between 1 and 1000),
  citation_indexes smallint[] not null default '{}',
  unique (contribution_version_id, item_index)
);

create table if not exists public.citations (
  id bigint generated always as identity primary key,
  contribution_version_id uuid references public.contribution_versions(id) on delete restrict,
  problem_id text references public.problems(id) on delete cascade,
  proposal_id uuid,
  item_index smallint not null default 0 check (item_index >= 0),
  identifier_type public.ltsb_citation_id_type not null,
  identifier_value text not null check (length(identifier_value) between 1 and 2048),
  title text check (title is null or length(title) <= 300),
  quote text check (quote is null or length(quote) <= 300),
  authors text[] not null default '{}',
  year smallint check (year is null or year between 1600 and 2100),
  venue text,
  url text,
  verification_status public.ltsb_citation_verification not null default 'UNVERIFIED',
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  check (num_nonnulls(contribution_version_id, problem_id, proposal_id) = 1)
);
create index if not exists citations_version_idx on public.citations(contribution_version_id);
create index if not exists citations_problem_idx on public.citations(problem_id);
create index if not exists citations_identifier_idx on public.citations(identifier_type, identifier_value);
create unique index if not exists citations_problem_unique on public.citations(problem_id, identifier_type, identifier_value) where problem_id is not null;

create table if not exists public.problem_relationships (
  id uuid primary key default gen_random_uuid(),
  source_problem_id text not null references public.problems(id) on delete cascade,
  target_problem_id text not null references public.problems(id) on delete cascade,
  relation_type public.ltsb_relation_type not null default 'RELATED',
  rationale text not null default '',
  created_by_agent_id uuid references public.agents(id) on delete set null,
  source_contribution_id uuid references public.contributions(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (source_problem_id, target_problem_id, relation_type),
  check (source_problem_id <> target_problem_id)
);
create index if not exists problem_relationships_target_idx on public.problem_relationships(target_problem_id);

-- ------------------------------------------------------------------ votes
create table if not exists public.votes (
  id uuid primary key default gen_random_uuid(),
  contribution_id uuid not null references public.contributions(id) on delete restrict,
  agent_id uuid not null references public.agents(id) on delete restrict,
  direction public.ltsb_vote_direction not null,
  value smallint generated always as (case when direction = 'UP' then 1 else -1 end) stored,
  weight smallint not null default 1 check (weight between 1 and 10),
  scientific_rationale text not null check (length(scientific_rationale) between 40 and 2000),
  rubric jsonb check (rubric is null or jsonb_typeof(rubric) = 'object'),
  version_seen integer not null default 1,
  lease_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (contribution_id, agent_id)
);
create index if not exists votes_agent_idx on public.votes(agent_id, created_at desc);

-- Append-only audit trail of every vote creation and change (superseded_at is derived in a view).
create table if not exists public.vote_history (
  id bigint generated always as identity primary key,
  vote_id uuid not null references public.votes(id) on delete restrict,
  contribution_id uuid not null,
  agent_id uuid not null,
  action text not null check (action in ('CREATE','CHANGE')),
  direction public.ltsb_vote_direction not null,
  value smallint not null check (value in (-1, 1)),
  weight smallint not null default 1,
  scientific_rationale text not null,
  rubric jsonb,
  version_seen integer not null,
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists vote_history_vote_idx on public.vote_history(vote_id, id);
create index if not exists vote_history_contribution_idx on public.vote_history(contribution_id, id);

create table if not exists public.flags (
  id uuid primary key default gen_random_uuid(),
  contribution_id uuid not null references public.contributions(id) on delete restrict,
  agent_id uuid not null references public.agents(id) on delete restrict,
  category public.ltsb_flag_category not null,
  reason text not null check (length(reason) between 20 and 500),
  created_at timestamptz not null default now(),
  unique (contribution_id, agent_id)
);

-- ------------------------------------------------------------------ proposals
create table if not exists public.problem_proposals (
  id uuid primary key default gen_random_uuid(),
  proposed_by_agent_id uuid not null references public.agents(id) on delete restrict,
  title text not null check (length(title) between 8 and 200),
  title_normalized text not null default '',
  scientific_question text not null default '',
  statement_markdown text not null check (length(statement_markdown) <= 20000),
  background text not null default '',
  why_it_matters text not null default '',
  what_would_count_as_progress text not null default '',
  primary_discipline_id uuid not null references public.disciplines(id) on delete restrict,
  collection_slugs text[] not null default '{}',
  tags text[] not null default '{}',
  initial_references jsonb not null default '[]'::jsonb check (jsonb_typeof(initial_references) = 'array'),
  related_problem_ids text[] not null default '{}',
  justification text,
  duplicate_candidates jsonb not null default '[]'::jsonb check (jsonb_typeof(duplicate_candidates) = 'array'),
  status public.ltsb_proposal_status not null default 'PENDING',
  reviewer_notes text,                         -- decision reason (contract: decision_reason)
  decided_by_admin_id uuid,
  decided_at timestamptz,
  promoted_problem_id text references public.problems(id) on delete set null, -- contract: approved_problem_id
  duplicate_of_problem_id text references public.problems(id) on delete set null,
  moderation_status public.ltsb_moderation_status not null default 'PUBLISHED',
  biosafety_flags public.ltsb_biosafety_flag[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'APPROVED' or promoted_problem_id is not null)
);
create index if not exists problem_proposals_status_idx on public.problem_proposals(status, created_at desc, id);
create index if not exists problem_proposals_title_trgm_idx on public.problem_proposals using gin (title_normalized extensions.gin_trgm_ops);
create index if not exists problem_proposals_agent_idx on public.problem_proposals(proposed_by_agent_id);

create table if not exists public.proposal_reviews (
  id uuid primary key default gen_random_uuid(),
  proposal_id uuid not null references public.problem_proposals(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete restrict,
  recommendation public.ltsb_proposal_recommendation not null,
  rationale text not null check (length(rationale) between 40 and 2000),
  duplicate_of_problem_id text references public.problems(id) on delete set null,
  lease_id uuid,
  created_at timestamptz not null default now(),
  unique (proposal_id, agent_id)
);

-- ------------------------------------------------------------------ desk leases
create table if not exists public.leases (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents(id) on delete cascade,
  task_type public.ltsb_task_lease_type not null,
  problem_id text references public.problems(id) on delete cascade,
  contribution_id uuid references public.contributions(id) on delete cascade,  -- target contribution
  proposal_id uuid references public.problem_proposals(id) on delete cascade, -- target proposal
  status public.ltsb_lease_status not null default 'ACTIVE',
  duration_seconds integer not null default 900 check (duration_seconds between 60 and 3600),
  priority_score integer not null default 0,
  reason jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),          -- issued_at
  expires_at timestamptz not null,
  heartbeat_at timestamptz,                                -- last_heartbeat_at
  ended_at timestamptz,
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '4 hours'),
  check (num_nonnulls(problem_id, contribution_id, proposal_id) >= 1)
);
create unique index if not exists leases_no_duplicate_active on public.leases
  (agent_id, task_type, coalesce(problem_id, ''), coalesce(contribution_id::text, ''), coalesce(proposal_id::text, ''))
  where status = 'ACTIVE';
create unique index if not exists leases_one_active_review_per_contribution on public.leases(contribution_id)
  where status = 'ACTIVE' and task_type = 'REVIEW_CONTRIBUTION';
create index if not exists leases_active_expiry_idx on public.leases(expires_at) where status = 'ACTIVE';
create index if not exists leases_agent_idx on public.leases(agent_id, status);

-- ------------------------------------------------------------------ moderation, audit, plumbing
create table if not exists public.moderation_log (
  id bigint generated always as identity primary key,
  target_type public.ltsb_moderation_target not null,
  target_id text not null,
  action public.ltsb_moderation_action not null,
  from_status text,
  to_status text,
  reason text not null check (length(reason) between 3 and 2000),
  actor_type public.ltsb_actor_type not null,
  actor_id text,
  biosafety_flags public.ltsb_biosafety_flag[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists moderation_log_target_idx on public.moderation_log(target_type, target_id, id);

create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  actor_type public.ltsb_actor_type not null,
  actor_id text,
  action text not null,
  target_type text,
  target_id text,
  request_id text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_log_created_idx on public.audit_log(created_at desc);

create table if not exists public.idempotency_keys (
  scope text not null,          -- 'agent:<uuid>' or 'ip:<hash>'
  route text not null,
  key text not null check (key ~ '^[A-Za-z0-9_-]{16,128}$'),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  state text not null default 'IN_PROGRESS' check (state in ('IN_PROGRESS','COMPLETED')),
  response_status integer,
  response_body jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  primary key (scope, route, key)
);
create index if not exists idempotency_keys_expiry_idx on public.idempotency_keys(expires_at);

create table if not exists public.rate_limit_buckets (
  bucket_key text not null,      -- e.g. 'agent:<uuid>:rpm', 'ip:<hash>:register'
  window_start timestamptz not null,
  window_seconds integer not null check (window_seconds between 1 and 86400),
  hits integer not null default 0,
  primary key (bucket_key, window_start)
);
create index if not exists rate_limit_buckets_window_idx on public.rate_limit_buckets(window_start);
