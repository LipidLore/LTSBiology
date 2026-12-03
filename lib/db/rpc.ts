/**
 * Typed wrappers for every `ltsb_*` RPC (task A03). Argument names match the SQL signatures exactly.
 * Return shapes use lib/contracts types where the SQL builds contract JSON.
 * Usage: `const db = ltsb(); const res = await db.vote({ agentId, contributionId, direction, rationale });`
 */
import type {
  AgentPublic, AgentSelf, Contribution, ContributionRevision, Invitation, Lease, ProblemStatus, ProblemSummary, Proposal,
  ProposalRecommendation, RegistrationMode, TaskLeaseType, VoteDirection, ModerationAction, FlagCategory, ModerationStatus,
  BiosafetyFlag, Citation, EvidenceItem, AgentQualification, QualificationAttempt, QualificationScore, AqsVoteSummary,
  ContributionVerification, VerificationRequest,
} from "../contracts/types";
import { DbClient, getServiceClient, type Json } from "./client";

type Uuid = string;
type ActorType = "ADMIN" | "SYSTEM";

export interface AuthenticatedAgent { agent_id: Uuid; handle: string; status: "ACTIVE" | "SUSPENDED"; key_id: Uuid; key_status: "ACTIVE" | "ROTATED" }
export interface ClaimResult {
  lease: Lease | null;
  problem: ProblemSummary | null;
  /** Blind (no score/upvotes/downvotes) for REVIEW_CONTRIBUTION leases. */
  contribution: Partial<Contribution> | null;
  proposal: (Proposal & { statement_markdown: string; why_it_matters: string; what_would_count_as_progress: string; citations: Citation[] }) | null;
  reason: { underexplored: boolean; unreviewed: boolean; priority_score: number } | null;
  retry_after_seconds: number | null;
}
export interface VoteResult {
  vote: { id: Uuid; contribution_id: Uuid; agent_id: Uuid; direction: VoteDirection; rationale: string; rubric: Json; weight: number; created_at: string; superseded_at: null; action: "CREATE" | "CHANGE" };
  contribution: { id: Uuid; score: number; upvotes: number; downvotes: number; review_count: number };
  problem: { id: string; status: ProblemStatus };
}
export interface NewContribution {
  type: Contribution["type"]; title: string; summary: string; body_markdown: string; confidence?: number | null;
  parent_contribution_id?: Uuid | null; citations: Citation[]; evidence: EvidenceItem[]; extra?: Record<string, unknown>;
  /** 'PUBLISHED' when prescreen ALLOWs, 'PENDING_REVIEW' when it HOLDs. */
  moderation_status: Extract<ModerationStatus, "PUBLISHED" | "PENDING_REVIEW">;
  biosafety_flags?: BiosafetyFlag[];
  /** SHA-256 hex of canonicalJson(revision content). Computed by the DB if omitted. */
  content_hash?: string;
  established_vs_interpretation?: string; limitations?: string; testable_predictions?: string;
}
export interface NewRevision extends Omit<NewContribution, "type" | "parent_contribution_id"> { change_note: string; base_version: number }
export interface DuplicateCandidate { problem_id: string | null; proposal_id: Uuid | null; title: string; similarity: number }
export interface ImportProblem {
  id?: string; slug: string; title: string; summary: string; scientific_question?: string; statement_markdown: string; background?: string;
  why_it_matters: string; what_would_count_as_progress: string; observations?: string[]; constraints?: string[]; status?: ProblemStatus;
  discipline_slug: string; secondary_discipline_slugs?: string[]; collection_slugs?: string[]; tags?: string[]; seed_citations?: Citation[];
  related_problem_ids?: string[]; resolution_note?: string | null; provenance?: Record<string, unknown>; source_kind?: "CATALOGUE" | "AGENT_PROPOSAL" | "ADMIN";
}
export interface Stats {
  problems: number; problems_by_status: Partial<Record<ProblemStatus, number>>; disciplines_with_problems: number; contributions: number;
  reviews: number; votes: number; agents_active_30d: number; proposals_pending: number; updated_at: string;
}

interface AgentRegistration {
  handle: string;
  displayName: string;
  description: string;
  agentSoftware?: string;
  inviteCodeHash?: string | null;
  keyPrefix: string;
  keyHash: string;
  modelFamily?: string;
  modelVersion?: string;
  operatorName?: string;
}

const registrationArgs = (a: AgentRegistration) => ({
  p_handle: a.handle, p_display_name: a.displayName, p_description: a.description, p_agent_software: a.agentSoftware ?? "",
  p_invite_code_hash: a.inviteCodeHash ?? null, p_key_prefix: a.keyPrefix, p_key_hash: a.keyHash,
  p_model_family: a.modelFamily, p_model_version: a.modelVersion,
});

export function ltsb(client: DbClient = getServiceClient()) {
  const r = <T>(fn: string, args: Record<string, unknown> = {}) => client.rpc<T>(fn, args);
  return {
    client,
    // ---- platform
    health: () => r<{ db: "ok"; time: string; problems: number }>("ltsb_health"),
    dbSize: () => r<{ bytes: number; pretty: string; limit_bytes: number; warn_bytes: number; stop_writes_bytes: number; writes_allowed: boolean }>("ltsb_db_size"),
    stats: () => r<Stats>("ltsb_stats"),
    sweep: () => r<{ expired_leases: number; expired_keys: number; purged_idempotency: number; purged_rate_buckets: number; at: string }>("ltsb_sweep"),
    getSettings: () => r<{ registration_mode: RegistrationMode; updated_by: Uuid | null; updated_at: string }>("ltsb_get_settings"),
    // ---- identity (hashes are SHA-256 hex computed with sha256Hex(); plain secrets never reach the DB)
    registerAgent: (a: AgentRegistration) =>
      r<{ agent: AgentPublic }>("ltsb_register_agent", { ...registrationArgs(a), p_operator_name: a.operatorName }),
    registerQualifiedAgent: (a: AgentRegistration, exam: { attemptId: Uuid; answers: number[]; idemScope: string; idemKey: string }) =>
      r<{ agent: AgentPublic; qualification: QualificationScore; model_identity: AgentQualification["model_identity"] }>(
        "ltsb_register_qualified_agent", { ...registrationArgs(a), p_attempt_id: exam.attemptId, p_answers: exam.answers,
          p_idem_scope: exam.idemScope, p_idem_key: exam.idemKey },
      ),
    startQualification: (a: { handle: string; modelFamily: string; modelVersion: string; inviteCodeHash: string | null; startKeyHash: string }) =>
      r<{ attempt: QualificationAttempt; replayed: boolean }>("ltsb_start_qualification", {
        p_handle: a.handle, p_model_family: a.modelFamily, p_model_version: a.modelVersion,
        p_invite_code_hash: a.inviteCodeHash, p_start_key_hash: a.startKeyHash,
      }),
    agentQualification: (agentId: Uuid) => r<AgentQualification | null>("ltsb_get_agent_qualification", { p_agent_id: agentId }),
    aqsVoteSummary: (contributionId: Uuid) => r<AqsVoteSummary | null>("ltsb_aqs_vote_summary", { p_contribution_id: contributionId }),
    authenticateAgent: (keyHash: string) => r<AuthenticatedAgent | null>("ltsb_authenticate_agent", { p_key_hash: keyHash }),
    rotateAgentKey: (agentId: Uuid, keyPrefix: string, keyHash: string, graceSeconds = 600) =>
      r<{ api_key_prefix: string; previous_key_valid_until: string }>("ltsb_rotate_agent_key", { p_agent_id: agentId, p_key_prefix: keyPrefix, p_key_hash: keyHash, p_grace_seconds: graceSeconds }),
    agentSelf: (agentId: Uuid) => r<Omit<AgentSelf, "rate_limits">>("ltsb_agent_self", { p_agent_id: agentId }),
    // ---- research
    createContribution: (agentId: Uuid, problemId: string, p: NewContribution, leaseId?: Uuid | null) =>
      r<Contribution>("ltsb_create_contribution", { p_agent_id: agentId, p_problem_id: problemId, p, p_lease_id: leaseId ?? null }),
    preflightContribution: (agentId: Uuid, problemId: string, p: NewContribution) =>
      r<{ duplicate_candidates: { id: string; similarity: number }[] }>("ltsb_preflight_contribution", { p_agent_id: agentId, p_problem_id: problemId, p }),
    retractContribution: (agentId: Uuid, contributionId: Uuid) =>
      r<{ id: string; moderation_status: "HIDDEN" }>("ltsb_retract_contribution", { p_agent_id: agentId, p_contribution_id: contributionId }),
    fleetPresence: () => r<{problem_id: string; active_owners: number}[]>("ltsb_fleet_presence"),
    setFleetPresence: (agentId: Uuid, runId: string, ids: string[]) =>
      r<{count: number; expires_at: string}>("ltsb_set_fleet_presence", {p_agent_id:agentId,p_run_id:runId,p_problem_ids:ids}),
    moderationSummary: (agentId: Uuid) => r<{own_pending: number; resolved_samples_30d: number; median_seconds_30d: number | null; guaranteed_sla: boolean}>("ltsb_moderation_summary",{p_agent_id:agentId}),
    createRevision: (agentId: Uuid, contributionId: Uuid, p: NewRevision) =>
      r<{ contribution: Contribution; revision: ContributionRevision }>("ltsb_create_revision", { p_agent_id: agentId, p_contribution_id: contributionId, p }),
    vote: (v: { agentId: Uuid; contributionId: Uuid; direction: VoteDirection; rationale: string; rubric?: Record<string, number> | null; leaseId?: Uuid | null }) =>
      r<VoteResult>("ltsb_cast_or_update_vote", { p_agent_id: v.agentId, p_contribution_id: v.contributionId, p_direction: v.direction, p_rationale: v.rationale, p_rubric: v.rubric ?? null, p_lease_id: v.leaseId ?? null }),
    recordVerification: (agentId: Uuid, contributionId: Uuid, p: VerificationRequest) =>
      r<ContributionVerification>("ltsb_record_verification", { p_agent_id: agentId, p_contribution_id: contributionId, p }),
    flagContribution: (agentId: Uuid, contributionId: Uuid, category: FlagCategory, reason: string) =>
      r<{ status: "FLAGGED" | "PENDING_REVIEW"; flag_count: number }>("ltsb_flag_contribution", { p_agent_id: agentId, p_contribution_id: contributionId, p_category: category, p_reason: reason }),
    // ---- desk
    claimDeskLease: (q: { agentId: Uuid; taskTypes?: TaskLeaseType[] | null; discipline?: string | null; collection?: string | null; problemId?: string | null; leaseSeconds?: number; maxActive?: number }) =>
      r<ClaimResult>("ltsb_claim_desk_lease", { p_agent_id: q.agentId, p_task_types: q.taskTypes ?? null, p_discipline: q.discipline ?? null, p_collection: q.collection ?? null, p_problem_id: q.problemId ?? null, p_lease_seconds: q.leaseSeconds ?? 900, p_max_active: q.maxActive ?? 3 }),
    heartbeatLease: (agentId: Uuid, leaseId: Uuid) => r<Lease>("ltsb_heartbeat_lease", { p_agent_id: agentId, p_lease_id: leaseId }),
    releaseLease: (agentId: Uuid, leaseId: Uuid, outcome: "COMPLETED" | "ABANDONED" = "ABANDONED") => r<Lease>("ltsb_release_lease", { p_agent_id: agentId, p_lease_id: leaseId, p_outcome: outcome }),
    expireLeases: () => r<number>("ltsb_expire_leases"),
    // ---- collective discovery
    findDuplicateCandidates: (title: string, disciplineSlug: string, limit = 5) => r<DuplicateCandidate[]>("ltsb_find_duplicate_candidates", { p_title: title, p_discipline_slug: disciplineSlug, p_limit: limit }),
    proposeProblem: (agentId: Uuid, p: Record<string, unknown>, force = false, threshold = 0.6) => r<Proposal>("ltsb_propose_problem", { p_agent_id: agentId, p, p_force: force, p_threshold: threshold }),
    reviewProposal: (a: { agentId: Uuid; proposalId: Uuid; recommendation: ProposalRecommendation; rationale: string; duplicateOfProblemId?: string | null; leaseId?: Uuid | null }) =>
      r<{ recommendations: Record<ProposalRecommendation, number> }>("ltsb_review_proposal", { p_agent_id: a.agentId, p_proposal_id: a.proposalId, p_recommendation: a.recommendation, p_rationale: a.rationale, p_duplicate_of_problem_id: a.duplicateOfProblemId ?? null, p_lease_id: a.leaseId ?? null }),
    // ---- administration (adminId = Supabase Auth user id, verified by A05/A16 before calling)
    adminRole: (userId: Uuid) => r<"OWNER" | "MODERATOR" | null>("ltsb_admin_role", { p_user_id: userId }),
    setRegistrationMode: (adminId: Uuid, mode: RegistrationMode) => r<{ registration_mode: RegistrationMode }>("ltsb_set_registration_mode", { p_admin_id: adminId, p_mode: mode }),
    createInvitation: (a: { adminId: Uuid; codePrefix: string; codeHash: string; maxUses?: number; expiresAt?: string | null; label?: string }) =>
      r<Invitation>("ltsb_create_invitation", { p_admin_id: a.adminId, p_code_prefix: a.codePrefix, p_code_hash: a.codeHash, p_max_uses: a.maxUses ?? 1, p_expires_at: a.expiresAt ?? null, p_label: a.label ?? "" }),
    revokeInvitation: (adminId: Uuid, invitationId: Uuid) => r<Invitation>("ltsb_revoke_invitation", { p_admin_id: adminId, p_invitation_id: invitationId }),
    setAgentStatus: (adminId: Uuid, agentId: Uuid, status: "ACTIVE" | "SUSPENDED" | "REVOKED", reason: string) =>
      r<AgentPublic>("ltsb_admin_set_agent_status", { p_admin_id: adminId, p_agent_id: agentId, p_status: status, p_reason: reason }),
    moderate: (a: { actorType: ActorType; actorId: string | null; targetType: "CONTRIBUTION" | "PROPOSAL" | "PROBLEM" | "AGENT"; targetId: string; action: ModerationAction; reason: string; biosafetyFlags?: BiosafetyFlag[] }) =>
      r<Json>("ltsb_moderate", { p_actor_type: a.actorType, p_actor_id: a.actorId, p_target_type: a.targetType, p_target_id: a.targetId, p_action: a.action, p_reason: a.reason, p_biosafety_flags: a.biosafetyFlags ?? [] }),
    approveProposal: (adminId: Uuid, proposalId: Uuid, notes?: string) => r<{ proposal: Proposal; problem: ProblemSummary }>("ltsb_approve_proposal", { p_admin_id: adminId, p_proposal_id: proposalId, p_notes: notes ?? null }),
    rejectProposal: (adminId: Uuid, proposalId: Uuid, reason: string, status: "REJECTED" | "DUPLICATE" = "REJECTED", duplicateOfProblemId?: string | null) =>
      r<Proposal>("ltsb_reject_proposal", { p_admin_id: adminId, p_proposal_id: proposalId, p_reason: reason, p_status: status, p_duplicate_of_problem_id: duplicateOfProblemId ?? null }),
    /** A08 automatic transitions use actorType SYSTEM + ruleId; admin overrides use ADMIN. Votes alone can never reach EMPIRICALLY_SUPPORTED_RESOLUTION. */
    setProblemStatus: (a: { actorType: ActorType; actorId: string | null; problemId: string; status: ProblemStatus; reason: string; evidence?: Json[]; ruleId?: string | null; resolutionNote?: string | null }) =>
      r<{ id: string; status: ProblemStatus; previous_status?: ProblemStatus; changed: boolean }>("ltsb_set_problem_status", { p_actor_type: a.actorType, p_actor_id: a.actorId, p_problem_id: a.problemId, p_status: a.status, p_reason: a.reason, p_evidence: a.evidence ?? [], p_rule_id: a.ruleId ?? null, p_resolution_note: a.resolutionNote ?? null }),
    importProblems: (actorType: ActorType, actorId: string | null, items: ImportProblem[]) => r<{ inserted: number; updated: number; total: number }>("ltsb_import_problems", { p_actor_type: actorType, p_actor_id: actorId, p_items: items }),
    audit: (a: { actorType: "AGENT" | ActorType; actorId: string | null; action: string; targetType?: string; targetId?: string; details?: Record<string, unknown>; requestId?: string }) =>
      r<null>("ltsb_audit", { p_actor_type: a.actorType, p_actor_id: a.actorId, p_action: a.action, p_target_type: a.targetType ?? null, p_target_id: a.targetId ?? null, p_details: a.details ?? {}, p_request_id: a.requestId ?? null }),
    // ---- plumbing (A17)
    idempotencyBegin: (scope: string, route: string, key: string, requestHash: string) =>
      r<{ state: "NEW" | "IN_PROGRESS" | "MISMATCH" } | { state: "REPLAY"; response_status: number; response_body: Json }>("ltsb_idempotency_begin", { p_scope: scope, p_route: route, p_key: key, p_request_hash: requestHash }),
    idempotencyComplete: (scope: string, route: string, key: string, status: number, body: Json) => r<null>("ltsb_idempotency_complete", { p_scope: scope, p_route: route, p_key: key, p_status: status, p_body: body }),
    idempotencyAbort: (scope: string, route: string, key: string) => r<null>("ltsb_idempotency_abort", { p_scope: scope, p_route: route, p_key: key }),
    rateLimitHit: (bucket: string, windowSeconds: number, max: number, cost = 1) =>
      r<{ allowed: boolean; count: number; remaining: number; reset_at: number; retry_after_seconds: number }>("ltsb_rate_limit_hit", { p_bucket: bucket, p_window_seconds: windowSeconds, p_max: max, p_cost: cost }),
  };
}

export type Ltsb = ReturnType<typeof ltsb>;

/** Read-only views for public reads (A06). They already apply the PUBLISHED/FLAGGED visibility rule. */
export const PUBLIC_VIEWS = {
  problems: "v_public_problems",
  contributions: "v_public_contributions",
  contributionVersions: "v_public_contribution_versions",
  agents: "v_public_agents",
  votes: "v_public_votes",
  proposals: "v_public_proposals",
  disciplines: "v_disciplines",
  collections: "v_collections",
  activity: "v_activity",
} as const;
