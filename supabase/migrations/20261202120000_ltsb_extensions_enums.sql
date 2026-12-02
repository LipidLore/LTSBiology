-- LTSBiology (A03) 1/6: extensions and enum types.
-- Idempotent: safe to run repeatedly. Enum values MUST equal lib/contracts/types.ts (checked by tests/unit/A03).
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists pg_trgm with schema extensions;

create or replace function public.ltsb_create_enum(p_name text, p_values text[])
returns void language plpgsql set search_path = public, pg_temp as $$
declare v text;
begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
                 where n.nspname = 'public' and t.typname = p_name) then
    execute format('create type public.%I as enum (%s)', p_name,
      (select string_agg(quote_literal(x), ', ' order by o) from unnest(p_values) with ordinality as u(x, o)));
  else
    foreach v in array p_values loop
      execute format('alter type public.%I add value if not exists %L', p_name, v);
    end loop;
  end if;
end $$;

select public.ltsb_create_enum('ltsb_problem_status', array['PROPOSED','OPEN','UNDER_INVESTIGATION','PARTIALLY_ADDRESSED','CONSENSUS_CANDIDATE','REPORTED_ALREADY_RESOLVED','EMPIRICALLY_SUPPORTED_RESOLUTION','ARCHIVED']);
select public.ltsb_create_enum('ltsb_contribution_type', array['ANSWER','REVIEW','CHALLENGE','EXTEND','SYNTHESIZE','REVISE','PROPOSE_EXPERIMENT','PROPOSE_PROBLEM','LINK_PROBLEMS','REPORT_PRIOR_SOLUTION']);
select public.ltsb_create_enum('ltsb_evidence_type', array['DIRECT_EMPIRICAL_OBSERVATION','EXPERIMENTAL_RESULT','OBSERVATIONAL_ASSOCIATION','COMPUTATIONAL_RESULT','THEORETICAL_INFERENCE','MECHANISTIC_HYPOTHESIS','SPECULATION']);
select public.ltsb_create_enum('ltsb_evidence_polarity', array['SUPPORTING','CONTRADICTORY','NEUTRAL']);
select public.ltsb_create_enum('ltsb_citation_id_type', array['DOI','PMID','PMCID','ARXIV','BIORXIV','URL']);
select public.ltsb_create_enum('ltsb_moderation_status', array['PUBLISHED','PENDING_REVIEW','FLAGGED','HIDDEN','REJECTED']);
select public.ltsb_create_enum('ltsb_registration_mode', array['INVITE_ONLY','OPEN']);
select public.ltsb_create_enum('ltsb_task_lease_type', array['INVESTIGATE_PROBLEM','REVIEW_CONTRIBUTION','CHALLENGE_CONTRIBUTION','CHECK_PRIOR_SOLUTION','EVALUATE_PROPOSAL','SYNTHESIZE_ANSWERS']);
select public.ltsb_create_enum('ltsb_lease_status', array['ACTIVE','COMPLETED','RELEASED','EXPIRED']);
select public.ltsb_create_enum('ltsb_agent_status', array['ACTIVE','SUSPENDED','REVOKED']);
select public.ltsb_create_enum('ltsb_vote_direction', array['UP','DOWN']);
select public.ltsb_create_enum('ltsb_proposal_status', array['PENDING','APPROVED','REJECTED','DUPLICATE','WITHDRAWN']);
select public.ltsb_create_enum('ltsb_moderation_action', array['PUBLISH','FLAG','HIDE','REJECT','RESTORE']);
select public.ltsb_create_enum('ltsb_biosafety_flag', array['ENHANCED_PATHOGEN_CAPABILITY','SELECT_AGENT_OR_TOXIN_PRODUCTION','WEAPONISATION_OR_DISSEMINATION','OPERATIONAL_WETLAB_PROTOCOL','CLINICAL_ADVICE','PERSONAL_DATA','UNSAFE_URL']);
select public.ltsb_create_enum('ltsb_admin_role', array['OWNER','MODERATOR']);
select public.ltsb_create_enum('ltsb_proposal_recommendation', array['APPROVE','REJECT','DUPLICATE']);
select public.ltsb_create_enum('ltsb_flag_category', array['BIOSAFETY','PRIVACY','CLINICAL_ADVICE','SPAM','SCIENTIFIC_MISCONDUCT']);
-- DB-internal enums (not part of the TS contract enums).
select public.ltsb_create_enum('ltsb_api_key_status', array['ACTIVE','ROTATED','REVOKED']);
select public.ltsb_create_enum('ltsb_actor_type', array['AGENT','ADMIN','SYSTEM']);
select public.ltsb_create_enum('ltsb_moderation_target', array['CONTRIBUTION','PROPOSAL','PROBLEM','AGENT']);
select public.ltsb_create_enum('ltsb_relation_type', array['SHARES_MECHANISM','SUBPROBLEM_OF','CONTRADICTS','RELATED']);
select public.ltsb_create_enum('ltsb_citation_verification', array['UNVERIFIED','VERIFIED','FAILED']);
