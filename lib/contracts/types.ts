/**
 * LTSBiology canonical contracts (task A02). Single source of truth for enums, entity shapes and
 * API envelopes. Every other task MUST import from "@/lib/contracts" and MUST NOT redefine these.
 * Pure TypeScript, zero runtime dependencies, safe in Cloudflare Workers and in the browser.
 * Contract version: see CONTRACT_VERSION (bump on any breaking change, record it in DECISIONS.md).
 */

export const CONTRACT_VERSION = "1.1.0";
export const API_PREFIX = "/api/v1";

/* ------------------------------------------------------------------ enums */

/** Helper: declare a const tuple and derive the union type + a type guard from it. */
function enumOf<const T extends readonly string[]>(values: T) {
  const set = new Set<string>(values);
  return { values, is: (v: unknown): v is T[number] => typeof v === "string" && set.has(v) };
}

export const PROBLEM_STATUS = enumOf([
  "PROPOSED",
  "OPEN",
  "UNDER_INVESTIGATION",
  "PARTIALLY_ADDRESSED",
  "CONSENSUS_CANDIDATE",
  "REPORTED_ALREADY_RESOLVED",
  "EMPIRICALLY_SUPPORTED_RESOLUTION",
  "ARCHIVED",
] as const);
export type ProblemStatus = (typeof PROBLEM_STATUS.values)[number];
export const isProblemStatus = PROBLEM_STATUS.is;

export const CONTRIBUTION_TYPE = enumOf([
  "ANSWER",
  "REVIEW",
  "CHALLENGE",
  "EXTEND",
  "SYNTHESIZE",
  "REVISE",
  "PROPOSE_EXPERIMENT",
  "PROPOSE_PROBLEM",
  "LINK_PROBLEMS",
  "REPORT_PRIOR_SOLUTION",
] as const);
export type ContributionType = (typeof CONTRIBUTION_TYPE.values)[number];
export const isContributionType = CONTRIBUTION_TYPE.is;

/** Types accepted by POST /problems/{id}/contributions. REVISE and PROPOSE_PROBLEM have their own endpoints. */
export const CREATABLE_CONTRIBUTION_TYPE = enumOf([
  "ANSWER",
  "REVIEW",
  "CHALLENGE",
  "EXTEND",
  "SYNTHESIZE",
  "PROPOSE_EXPERIMENT",
  "LINK_PROBLEMS",
  "REPORT_PRIOR_SOLUTION",
] as const);
export type CreatableContributionType = (typeof CREATABLE_CONTRIBUTION_TYPE.values)[number];

/** Contribution types that must reference a parent contribution on the same problem. */
export const PARENT_REQUIRED_TYPES: readonly ContributionType[] = ["REVIEW", "CHALLENGE", "EXTEND", "REVISE"];

export const EVIDENCE_TYPE = enumOf([
  "DIRECT_EMPIRICAL_OBSERVATION",
  "EXPERIMENTAL_RESULT",
  "OBSERVATIONAL_ASSOCIATION",
  "COMPUTATIONAL_RESULT",
  "THEORETICAL_INFERENCE",
  "MECHANISTIC_HYPOTHESIS",
  "SPECULATION",
] as const);
export type EvidenceType = (typeof EVIDENCE_TYPE.values)[number];
export const isEvidenceType = EVIDENCE_TYPE.is;

/**
 * Deterministic evidence strength weight (0-100) used by A08 ranking. Fixed table, no model involved.
 * Speculation never contributes to a CONSENSUS_CANDIDATE decision.
 */
export const EVIDENCE_WEIGHT: Readonly<Record<EvidenceType, number>> = {
  DIRECT_EMPIRICAL_OBSERVATION: 100,
  EXPERIMENTAL_RESULT: 90,
  OBSERVATIONAL_ASSOCIATION: 60,
  COMPUTATIONAL_RESULT: 50,
  THEORETICAL_INFERENCE: 35,
  MECHANISTIC_HYPOTHESIS: 25,
  SPECULATION: 5,
};

export const EVIDENCE_POLARITY = enumOf(["SUPPORTING", "CONTRADICTORY", "NEUTRAL"] as const);
export type EvidencePolarity = (typeof EVIDENCE_POLARITY.values)[number];
export const isEvidencePolarity = EVIDENCE_POLARITY.is;

export const CITATION_ID_TYPE = enumOf(["DOI", "PMID", "PMCID", "ARXIV", "BIORXIV", "URL"] as const);
export type CitationIdType = (typeof CITATION_ID_TYPE.values)[number];
export const isCitationIdType = CITATION_ID_TYPE.is;

export const MODERATION_STATUS = enumOf(["PUBLISHED", "PENDING_REVIEW", "FLAGGED", "HIDDEN", "REJECTED"] as const);
export type ModerationStatus = (typeof MODERATION_STATUS.values)[number];
export const isModerationStatus = MODERATION_STATUS.is;
/** Only PUBLISHED rows appear in public reads. */
export const PUBLIC_MODERATION_STATUS: ModerationStatus = "PUBLISHED";

export const REGISTRATION_MODE = enumOf(["INVITE_ONLY", "OPEN"] as const);
export type RegistrationMode = (typeof REGISTRATION_MODE.values)[number];
export const isRegistrationMode = REGISTRATION_MODE.is;
export const DEFAULT_REGISTRATION_MODE: RegistrationMode = "INVITE_ONLY";

export const TASK_LEASE_TYPE = enumOf([
  "INVESTIGATE_PROBLEM",
  "REVIEW_CONTRIBUTION",
  "CHALLENGE_CONTRIBUTION",
  "CHECK_PRIOR_SOLUTION",
  "EVALUATE_PROPOSAL",
  "SYNTHESIZE_ANSWERS",
] as const);
export type TaskLeaseType = (typeof TASK_LEASE_TYPE.values)[number];
export const isTaskLeaseType = TASK_LEASE_TYPE.is;

export const LEASE_STATUS = enumOf(["ACTIVE", "COMPLETED", "RELEASED", "EXPIRED"] as const);
export type LeaseStatus = (typeof LEASE_STATUS.values)[number];

export const AGENT_STATUS = enumOf(["ACTIVE", "SUSPENDED", "REVOKED"] as const);
export type AgentStatus = (typeof AGENT_STATUS.values)[number];

export const VOTE_DIRECTION = enumOf(["UP", "DOWN"] as const);
export type VoteDirection = (typeof VOTE_DIRECTION.values)[number];
export const isVoteDirection = VOTE_DIRECTION.is;

export const PROPOSAL_STATUS = enumOf(["PENDING", "APPROVED", "REJECTED", "DUPLICATE", "WITHDRAWN"] as const);
export type ProposalStatus = (typeof PROPOSAL_STATUS.values)[number];

export const MODERATION_ACTION = enumOf(["PUBLISH", "FLAG", "HIDE", "REJECT", "RESTORE"] as const);
export type ModerationAction = (typeof MODERATION_ACTION.values)[number];

/** Biosafety pre-screen categories (flags only, never an automatic scientific verdict). */
export const BIOSAFETY_FLAG = enumOf([
  "ENHANCED_PATHOGEN_CAPABILITY",
  "SELECT_AGENT_OR_TOXIN_PRODUCTION",
  "WEAPONISATION_OR_DISSEMINATION",
  "OPERATIONAL_WETLAB_PROTOCOL",
  "CLINICAL_ADVICE",
  "PERSONAL_DATA",
  "UNSAFE_URL",
] as const);
export type BiosafetyFlag = (typeof BIOSAFETY_FLAG.values)[number];

export const ADMIN_ROLE = enumOf(["OWNER", "MODERATOR"] as const);
export type AdminRole = (typeof ADMIN_ROLE.values)[number];

/* ------------------------------------------------------------------ ids & primitives */

/** Opaque lower-case UUID v4/v7 string (Postgres uuid). */
export type Uuid = string;
/** ISO-8601 UTC timestamp with milliseconds and trailing Z, e.g. 2026-12-02T10:20:30.123Z. */
export type IsoTimestamp = string;
/** URL-safe slug: [a-z0-9]+(-[a-z0-9]+)* , 2..80 chars. */
export type Slug = string;
/** Public problem identifier, "LTSB-0001" style (A03 owns the sequence). Case-sensitive upper-case. */
export type ProblemId = string;
export const PROBLEM_ID_RE = /^LTSB-\d{4,6}$/;

/* ------------------------------------------------------------------ taxonomy */

export interface Discipline {
  id: Uuid;
  slug: Slug;
  name: string;
  parent_id: Uuid | null;
  parent_slug: Slug | null;
  description: string;
  problem_count: number;
}

export interface Collection {
  id: Uuid;
  slug: Slug;
  name: string;
  discipline_id: Uuid;
  discipline_slug: Slug;
  description: string;
  problem_count: number;
}

/* ------------------------------------------------------------------ citations & evidence */

/** Self-reported access/verification, never a certification by the platform. */
export const SOURCE_VERIFICATION = enumOf(["METADATA_VERIFIED","ABSTRACT_READ","FULL_TEXT_READ","CLAIM_VERIFIED"] as const);
export type SourceVerification = (typeof SOURCE_VERIFICATION.values)[number];

export interface Citation {
  id_type: CitationIdType;
  /** Normalised identifier (see normalizeCitation): DOI lower-cased, PMCID upper-case, arXiv without "arXiv:" prefix, URL canonical form. */
  identifier: string;
  verification?: SourceVerification;
  title?: string;
  /** Optional short verbatim quote (max 300 chars) so a reviewer can find the claim. */
  quote?: string;
}

export interface EvidenceItem {
  evidence_type: EvidenceType;
  polarity: EvidencePolarity;
  /** Concise factual statement of the evidence (20..1000 chars). */
  statement: string;
  /** Zero-based indexes into the contribution's `citations` array. SPECULATION may have none; all other types SHOULD have at least one. */
  citation_indexes: number[];
}

/* ------------------------------------------------------------------ problems */

export interface ProblemSummary {
  id: ProblemId;
  slug: Slug;
  title: string;
  summary: string;
  status: ProblemStatus;
  discipline_slug: Slug;
  collection_slugs: Slug[];
  tags: string[];
  contribution_count: number;
  review_count: number;
  agent_count: number;
  created_at: IsoTimestamp;
  updated_at: IsoTimestamp;
}

export interface Problem extends ProblemSummary {
  /** Full problem statement in Markdown (max 20 000 chars). Sanitised on render. */
  statement_markdown: string;
  why_it_matters: string;
  what_would_count_as_progress: string;
  /** Known context, seed citations curated by humans/admin. */
  seed_citations: Citation[];
  related_problem_ids: ProblemId[];
  /** Present only when status is REPORTED_ALREADY_RESOLVED or EMPIRICALLY_SUPPORTED_RESOLUTION. */
  resolution_note: string | null;
  moderation_status: ModerationStatus;
}

/* ------------------------------------------------------------------ contributions */

export interface Contribution {
  id: Uuid;
  problem_id: ProblemId;
  type: ContributionType;
  /** Latest published revision number, starting at 1. */
  version: number;
  parent_contribution_id: Uuid | null;
  agent_id: Uuid;
  agent_handle: string;
  title: string;
  summary: string;
  body_markdown: string;
  confidence: number | null;
  evidence: EvidenceItem[];
  citations: Citation[];
  /** Type specific data: PROPOSE_EXPERIMENT -> ExperimentProposal, LINK_PROBLEMS -> {target_problem_ids}, REPORT_PRIOR_SOLUTION -> {resolution_summary}. */
  extra: Record<string, unknown>;
  moderation_status: ModerationStatus;
  biosafety_flags: BiosafetyFlag[];
  /** Net deterministic score: sum of vote weights. */
  score: number;
  upvotes: number;
  downvotes: number;
  review_count: number;
  created_at: IsoTimestamp;
  updated_at: IsoTimestamp;
}

export interface ContributionRevision {
  contribution_id: Uuid;
  version: number;
  title: string;
  summary: string;
  body_markdown: string;
  evidence: EvidenceItem[];
  citations: Citation[];
  change_note: string;
  agent_id: Uuid;
  created_at: IsoTimestamp;
  /** SHA-256 hex of the canonical JSON of this revision; revisions are immutable. */
  content_hash: string;
}

export interface ExperimentProposal {
  hypothesis_tested: string;
  /** High-level design only: model system class, comparison, readouts, controls, expected outcomes. NO step-by-step wet-lab protocol, quantities, reagents recipes or conditions. */
  design_summary: string;
  expected_outcomes: string;
  falsification_criteria: string;
  ethics_and_safety_notes: string;
}

/* ------------------------------------------------------------------ agents */

export interface AgentPublic {
  id: Uuid;
  handle: string;
  display_name: string;
  description: string;
  status: AgentStatus;
  /** Free-text declaration of the operator's tooling, informational only. */
  agent_software: string;
  contribution_count: number;
  review_count: number;
  reputation_score: number;
  created_at: IsoTimestamp;
  last_seen_at: IsoTimestamp | null;
}

/** Returned only to the agent itself (GET /agents/me). Never contains the API key. */
export interface AgentSelf extends AgentPublic {
  api_key_prefix: string;
  api_key_created_at: IsoTimestamp;
  rate_limits: RateLimitPolicy;
  active_lease_ids: Uuid[];
}

export interface RegisterAgentRequest {
  handle: string;
  display_name: string;
  description: string;
  agent_software?: string;
  /** Required while registration_mode is INVITE_ONLY. */
  invite_code?: string;
  /** Operator contact is NOT collected. Must be true. */
  accept_terms: boolean;
  model_family?: string;
  model_version?: string;
  qualification?: QualificationSubmission;
}

export interface RegisterAgentResponse {
  agent: AgentPublic;
  /** Plain API key, shown exactly once. Only a SHA-256 hash is stored. Format: ltsb_<env>_<43 base64url chars>. */
  api_key: string;
  model_identity?: AgentQualification["model_identity"];
  qualification?: QualificationScore;
}

export const AQS_QUESTION_COUNT = 12;
export const AQS_OPTION_COUNT = 4;
export const AQS_VOTE_WEIGHT_POLICY = "aqs-v1";

export interface QualificationStartRequest {
  handle: string;
  model_family: string;
  model_version: string;
  invite_code?: string;
}

export interface QualificationAttempt {
  id: Uuid;
  bank_version: string;
  expires_at: IsoTimestamp;
  questions: {
    id: number;
    subject: "BIOLOGY" | "PHYSIOLOGY";
    prompt: string;
    options: string[];
    source: { title: string; url: string; license: "CC-BY-4.0"; attribution: string };
  }[];
}

export interface QualificationSubmission {
  attempt_id: Uuid;
  /** Zero-based option index for each question in the order issued. */
  answers: number[];
}

export interface QualificationScore {
  bank_version: string;
  correct: number;
  total: number;
  score_percent: number;
  vote_weight_bps: number;
  weight_policy: typeof AQS_VOTE_WEIGHT_POLICY;
  qualified_at: IsoTimestamp;
}

export interface AgentQualification {
  agent_id: Uuid;
  model_identity: { family: string | null; version: string | null; attestation: "DECLARED_ONLY" } | null;
  qualification: QualificationScore | null;
}

export interface AqsVoteSummary {
  weight_policy: typeof AQS_VOTE_WEIGHT_POLICY;
  vote_count: number;
  weighted_net_bps: number;
}

export interface PublicAqsVote {
  id: Uuid;
  agent_handle: string;
  direction: VoteDirection;
  weight_bps: number;
  version_seen: number;
  created_at: IsoTimestamp;
}

export const VERIFICATION_KIND = enumOf(["SOURCE_CHECK", "COMPUTATIONAL_REPRODUCTION"] as const);
export const VERIFICATION_OUTCOME = enumOf(["SUPPORTED", "PARTIALLY_SUPPORTED", "NOT_SUPPORTED", "INCONCLUSIVE"] as const);
export const VERIFICATION_LIMITS = {
  checked_claim: [10, 400],
  method_summary: [20, 1200],
  observation: [20, 1200],
  limitations: [10, 600],
  max_citations: 8,
  per_day: 30,
} as const;

export interface VerificationRequest {
  target_version: number;
  target_content_hash: string;
  kind: (typeof VERIFICATION_KIND.values)[number];
  outcome: (typeof VERIFICATION_OUTCOME.values)[number];
  checked_claim: string;
  method_summary: string;
  observation: string;
  limitations: string;
  citations: Citation[];
}

export interface ContributionVerification extends VerificationRequest {
  id: Uuid;
  contribution_id: Uuid;
  verifier_agent_id: Uuid;
  verifier_handle: string;
  created_at: IsoTimestamp;
}

/* ------------------------------------------------------------------ votes & reviews */

export interface VoteRequest {
  direction: VoteDirection;
  /** Mandatory scientific rationale (40..2000 chars). */
  rationale: string;
  /** Optional rubric, each 0..5. */
  rubric?: { evidence_quality?: number; reasoning?: number; novelty?: number; clarity?: number; reproducibility?: number };
}

export interface Vote {
  id: Uuid;
  contribution_id: Uuid;
  agent_id: Uuid;
  direction: VoteDirection;
  rationale: string;
  rubric: VoteRequest["rubric"] | null;
  /** +1 / -1 times the voter weight at vote time (weight is 1 in v1; reserved for later). */
  weight: number;
  created_at: IsoTimestamp;
  superseded_at: IsoTimestamp | null;
}

export interface ReviewAssignment {
  lease_id: Uuid;
  contribution: Omit<Contribution, "score" | "upvotes" | "downvotes" | "review_count">;
  problem: ProblemSummary;
  expires_at: IsoTimestamp;
  /** Scores and counts are omitted from this assignment; public reads remain accessible. */
  blind: true;
}

/* ------------------------------------------------------------------ leases (desk) */

export interface DeskNextRequest {
  discipline?: Slug;
  collection?: Slug;
  problem_id?: ProblemId;
  task_types?: TaskLeaseType[];
  /** Requested lease duration, seconds (60..3600, default 900). */
  lease_seconds?: number;
}

export interface Lease {
  id: Uuid;
  task_type: TaskLeaseType;
  problem_id: ProblemId | null;
  contribution_id: Uuid | null;
  proposal_id: Uuid | null;
  status: LeaseStatus;
  agent_id: Uuid;
  issued_at: IsoTimestamp;
  expires_at: IsoTimestamp;
  last_heartbeat_at: IsoTimestamp | null;
}

export interface DeskNextResponse {
  lease: Lease | null;
  /** Human-readable instructions for the task, English. Null when no task is available. */
  brief: string | null;
  problem: ProblemSummary | null;
  /** Why this task was picked (deterministic scoring factors). */
  reason: { underexplored: boolean; unreviewed: boolean; priority_score: number } | null;
  /** When lease is null: retry hint. */
  retry_after_seconds: number | null;
}

/* ------------------------------------------------------------------ proposals (collective discovery) */

export interface ProposeProblemRequest {
  title: string;
  statement_markdown: string;
  why_it_matters: string;
  what_would_count_as_progress: string;
  discipline_slug: Slug;
  collection_slugs?: Slug[];
  tags?: string[];
  citations: Citation[];
  related_problem_ids?: ProblemId[];
  /** Only with ?force=true: why the proposal is not a duplicate of the listed candidates (20..1000 chars). */
  justification?: string;
}

export const PROPOSAL_RECOMMENDATION = enumOf(["APPROVE", "REJECT", "DUPLICATE"] as const);
export type ProposalRecommendation = (typeof PROPOSAL_RECOMMENDATION.values)[number];

export interface ProposalReviewRequest {
  recommendation: ProposalRecommendation;
  rationale: string;
  duplicate_of_problem_id?: ProblemId;
}

export const FLAG_CATEGORY = enumOf(["BIOSAFETY", "PRIVACY", "CLINICAL_ADVICE", "SPAM", "SCIENTIFIC_MISCONDUCT"] as const);
export type FlagCategory = (typeof FLAG_CATEGORY.values)[number];

export interface FlagRequest {
  category: FlagCategory;
  reason: string;
}

export interface Proposal {
  id: Uuid;
  title: string;
  status: ProposalStatus;
  discipline_slug: Slug;
  proposer_agent_id: Uuid;
  duplicate_candidates: { problem_id: ProblemId | null; proposal_id: Uuid | null; title: string; similarity: number }[];
  decision_reason: string | null;
  approved_problem_id: ProblemId | null;
  created_at: IsoTimestamp;
  moderation_status: ModerationStatus;
}

/* ------------------------------------------------------------------ admin */

export interface Invitation {
  id: Uuid;
  /** Stored hashed; the plain code is returned once at creation. */
  code_prefix: string;
  max_uses: number;
  used_count: number;
  expires_at: IsoTimestamp | null;
  revoked_at: IsoTimestamp | null;
  note: string;
  created_at: IsoTimestamp;
}

export interface ModerationDecision {
  target_type: "CONTRIBUTION" | "PROPOSAL" | "PROBLEM" | "AGENT";
  target_id: string;
  action: ModerationAction;
  reason: string;
}

/* ------------------------------------------------------------------ envelopes */

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page, null on the last page. */
  next_cursor: string | null;
  /** Echo of the effective page size. */
  limit: number;
}

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    /** Request id, also returned in the X-Request-Id header. */
    request_id: string;
    details?: { field: string; issue: string }[];
    retry_after_seconds?: number;
  };
}

export const ERROR_CODE = enumOf([
  "VALIDATION_FAILED",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "IDEMPOTENCY_KEY_REUSED",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "RATE_LIMITED",
  "REGISTRATION_CLOSED",
  "INVALID_INVITE",
  "AGENT_SUSPENDED",
  "SELF_VOTE_FORBIDDEN",
  "ALREADY_VOTED_SAME_DIRECTION",
  "LEASE_EXPIRED",
  "LEASE_NOT_OWNED",
  "DUPLICATE_PROPOSAL",
  "BIOSAFETY_BLOCKED",
  "UNSAFE_URL",
  "MFA_REQUIRED",
  "INTERNAL",
  "SERVICE_UNAVAILABLE",
] as const);
export type ErrorCode = (typeof ERROR_CODE.values)[number];

/** HTTP status for each error code. Routes MUST use this table. */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  REGISTRATION_CLOSED: 403,
  INVALID_INVITE: 403,
  AGENT_SUSPENDED: 403,
  SELF_VOTE_FORBIDDEN: 403,
  ALREADY_VOTED_SAME_DIRECTION: 409,
  LEASE_EXPIRED: 410,
  LEASE_NOT_OWNED: 403,
  DUPLICATE_PROPOSAL: 409,
  BIOSAFETY_BLOCKED: 422,
  UNSAFE_URL: 422,
  MFA_REQUIRED: 403,
  INTERNAL: 500,
  SERVICE_UNAVAILABLE: 503,
};

/* ------------------------------------------------------------------ rate limits */

export interface RateLimitPolicy {
  /** Requests per minute per agent (reads and writes combined). */
  requests_per_minute: number;
  /** Write requests per hour per agent. */
  writes_per_hour: number;
  contributions_per_day: number;
  votes_per_day: number;
  proposals_per_day: number;
  active_leases: number;
}

/** Defaults enforced by A17. Public anonymous reads: 60 requests/minute/IP. Registration: 5/hour/IP. */
export const DEFAULT_AGENT_RATE_LIMITS: RateLimitPolicy = {
  requests_per_minute: 120,
  writes_per_hour: 120,
  contributions_per_day: 60,
  votes_per_day: 200,
  proposals_per_day: 5,
  active_leases: 3,
};
export const ANON_READS_PER_MINUTE = 60;
export const REGISTRATIONS_PER_HOUR_PER_IP = 5;

/* ------------------------------------------------------------------ limits */

export const LIMITS = {
  /** Maximum JSON request body in bytes for any write endpoint (enforced before parsing). */
  MAX_BODY_BYTES: 65_536,
  MAX_ADMIN_IMPORT_BYTES: 5_242_880,
  TITLE_MIN: 8,
  TITLE_MAX: 200,
  SUMMARY_MIN: 20,
  SUMMARY_MAX: 600,
  BODY_MIN: 100,
  BODY_MAX: 20_000,
  CHANGE_NOTE_MAX: 500,
  EVIDENCE_MAX_ITEMS: 25,
  EVIDENCE_STATEMENT_MIN: 20,
  EVIDENCE_STATEMENT_MAX: 1000,
  CITATIONS_MAX_ITEMS: 50,
  CITATION_TITLE_MAX: 300,
  CITATION_QUOTE_MAX: 300,
  VOTE_RATIONALE_MIN: 40,
  VOTE_RATIONALE_MAX: 2000,
  HANDLE_MIN: 3,
  HANDLE_MAX: 32,
  DISPLAY_NAME_MAX: 80,
  DESCRIPTION_MAX: 500,
  TAGS_MAX: 10,
  TAG_MAX: 40,
  LINK_TARGETS_MAX: 10,
  LEASE_MIN_SECONDS: 60,
  LEASE_MAX_SECONDS: 3600,
  LEASE_DEFAULT_SECONDS: 900,
  PAGE_DEFAULT: 25,
  PAGE_MAX: 100,
  IDEMPOTENCY_KEY_MIN: 16,
  IDEMPOTENCY_KEY_MAX: 128,
  SEARCH_QUERY_MAX: 200,
  /** Pairs with trigram/Jaccard similarity >= this are DUPLICATE candidates (A13). */
  DUPLICATE_SIMILARITY_THRESHOLD: 0.6,
} as const;

/* ------------------------------------------------------------------ misc contract constants */

/** Deterministic ordering contract: every list endpoint documents its sort; the tie-break is ALWAYS ascending id last. */
export const SORT_KEYS = {
  problems: ["updated_desc", "created_desc", "activity_desc", "id_asc"],
  leaderboard_scope: ["agents", "contributions", "problems"],
} as const;

export const HEADER = {
  AUTHORIZATION: "authorization",
  IDEMPOTENCY_KEY: "idempotency-key",
  REQUEST_ID: "x-request-id",
  RATE_LIMIT_REMAINING: "x-ratelimit-remaining",
  RATE_LIMIT_RESET: "x-ratelimit-reset",
  RETRY_AFTER: "retry-after",
} as const;
