/**
 * Voting & review engine services (task A08). Route handlers stay thin; everything that touches the database goes
 * through the typed `ltsb_*` RPC facade (`authDeps().db()`), so tests inject an in-memory fake with `setAuthDeps`.
 *
 * - castVote: one atomic RPC (`ltsb_cast_or_update_vote`: vote row + vote_history + counters + reputation + lease completion
 *   in a single transaction), then deterministic problem-status re-evaluation (evaluateProblemStatus) applied through
 *   `ltsb_set_problem_status` (actor SYSTEM + rule_id, recorded in problem_status_history).
 * - nextReviewAssignment: `ltsb_claim_desk_lease` restricted to REVIEW_CONTRIBUTION (FOR UPDATE SKIP LOCKED, never own work,
 *   never twice, fewest reviews first) and returned blind (no score / vote counts / verdicts).
 */
import type { Contribution, ProblemStatus, ProblemSummary, ReviewAssignment, Vote, VoteRequest } from "../contracts/types";
import { DEFAULT_AGENT_RATE_LIMITS } from "../contracts/types";
import { ApiError } from "../api/errors";
import type { Ltsb, VoteResult } from "../db/rpc";
import type { Json } from "../db/client";
import { authDeps } from "../auth/deps";
import { enforceRateLimit } from "../auth/rateLimit";
import { screenPublicText } from "../safety";
import { evaluateProblemStatus, STATUS_THRESHOLDS, type StatusContribution, type StatusDecision, type StatusEvaluation } from "./status";

export const VOTES_PER_DAY = DEFAULT_AGENT_RATE_LIMITS.votes_per_day;
export const REVIEW_LEASE_SECONDS = 900;
export const REVIEW_RETRY_AFTER_SECONDS = 300;

export interface VoteResponse {
  vote: Vote;
  contribution: { id: string; score: number; upvotes: number; downvotes: number; review_count: number };
  problem: { id: string; status: ProblemStatus };
}

const PAGE = 1000;
const enc = encodeURIComponent;

/** Load everything evaluateProblemStatus needs for one problem (public contributions, distinct upvoters, last decision). */
export async function loadStatusInput(db: Ltsb, problemId: string): Promise<{ current: ProblemStatus; contributions: StatusContribution[]; last: StatusDecision | null } | null> {
  const prob = await db.client.select<{ id: string; status: ProblemStatus }>("problems", `select=id,status&id=eq.${enc(problemId)}&limit=1`);
  if (!prob.rows.length) return null;
  type Row = Omit<StatusContribution, "upvoters">;
  const rows: Row[] = [];
  let after: string | null = null;
  for (;;) {
    const q: string =
      `select=id,type,moderation_status,agent_id,parent_contribution_id,score,created_at,evidence&problem_id=eq.${enc(problemId)}` +
      (after ? `&id=gt.${enc(after)}` : "") + `&order=id.asc&limit=${PAGE}`;
    const page = await db.client.select<Row>("v_public_contributions", q);
    rows.push(...page.rows);
    if (page.rows.length < PAGE) break;
    after = page.rows[page.rows.length - 1].id;
  }
  const minScore = Math.min(STATUS_THRESHOLDS.PARTIAL_MIN_SCORE, STATUS_THRESHOLDS.PRIOR_SOLUTION_MIN_SCORE);
  const candidates = rows.filter((r) => (r.type === "ANSWER" || r.type === "REPORT_PRIOR_SOLUTION") && r.score >= minScore).map((r) => r.id);
  const upvoters = new Map<string, Set<string>>();
  if (candidates.length) {
    const v = await db.client.select<{ contribution_id: string; agent_id: string }>(
      "v_public_votes", `select=contribution_id,agent_id&direction=eq.UP&contribution_id=in.(${candidates.map(enc).join(",")})&order=id.asc`,
    );
    for (const r of v.rows) {
      if (!upvoters.has(r.contribution_id)) upvoters.set(r.contribution_id, new Set());
      upvoters.get(r.contribution_id)!.add(r.agent_id);
    }
  }
  const hist = await db.client.select<StatusDecision>(
    "problem_status_history", `select=decided_by_type,from_status,to_status&problem_id=eq.${enc(problemId)}&order=id.desc&limit=1`,
  );
  return {
    current: prob.rows[0].status,
    contributions: rows.map((r) => ({ ...r, evidence: Array.isArray(r.evidence) ? r.evidence : [], upvoters: upvoters.get(r.id)?.size ?? 0 })),
    last: hist.rows[0] ?? null,
  };
}

/**
 * Re-evaluate one problem and apply each transition step through ltsb_set_problem_status (SYSTEM + rule_id).
 * Idempotent: re-running with unchanged data produces no steps.
 */
export async function reevaluateProblemStatus(db: Ltsb, problemId: string): Promise<StatusEvaluation | null> {
  const input = await loadStatusInput(db, problemId);
  if (!input) return null;
  const evaluation = evaluateProblemStatus({ problem_id: problemId, current: input.current, contributions: input.contributions, last_decision: input.last });
  for (const s of evaluation.steps) {
    await db.setProblemStatus({
      actorType: "SYSTEM", actorId: null, problemId, status: s.to, reason: s.reason, ruleId: s.rule_id,
      evidence: s.evidence as unknown as Json[],
    });
  }
  return evaluation;
}

function toVote(v: VoteResult["vote"]): Vote {
  return {
    id: v.id, contribution_id: v.contribution_id, agent_id: v.agent_id, direction: v.direction, rationale: v.rationale,
    rubric: (v.rubric ?? null) as Vote["rubric"], weight: v.weight, created_at: v.created_at, superseded_at: null,
  };
}

/** Cast or flip a vote (contract section 5). Errors (403 SELF_VOTE_FORBIDDEN, 404, 409 ALREADY_VOTED_SAME_DIRECTION) come from the RPC. */
export async function castVote(agentId: string, contributionId: string, req: VoteRequest, leaseId: string | null = null): Promise<VoteResponse> {
  const db = authDeps().db();
  // Vote rationales are public free text: same privacy/biosafety pre-screen as contributions (A17 finding B2).
  // BLOCK is rejected (422); HOLD is not applicable (a vote has no moderation queue) and passes, as the contract allows.
  const s = screenPublicText(req.rationale);
  if (s.decision === "BLOCK") throw new ApiError("BIOSAFETY_BLOCKED", s.message!);
  await enforceRateLimit(`agent:${agentId}:votes:day`, VOTES_PER_DAY, 86_400);
  const r = await db.vote({ agentId, contributionId, direction: req.direction, rationale: req.rationale, rubric: (req.rubric ?? null) as Record<string, number> | null, leaseId });
  let status = r.problem.status;
  try {
    const evaluation = await reevaluateProblemStatus(db, r.problem.id);
    if (evaluation) status = evaluation.to;
  } catch (e) {
    // The vote is committed; status evaluation is idempotent and re-runs on the next vote/moderation change.
    console.error(JSON.stringify({ level: "error", msg: "status_reevaluation_failed", problem_id: r.problem.id, err: e instanceof Error ? e.message.slice(0, 200) : "unknown" }));
  }
  return {
    vote: toVote(r.vote),
    contribution: { id: r.contribution.id, score: r.contribution.score, upvotes: r.contribution.upvotes, downvotes: r.contribution.downvotes, review_count: r.contribution.review_count },
    problem: { id: r.problem.id, status },
  };
}

const HIDDEN_FROM_REVIEWERS = ["score", "upvotes", "downvotes", "votes", "votes_public", "reviews", "verdicts", "review_count"] as const;

/** Strip every vote/score/verdict field from a contribution handed to a blind reviewer. */
export function blindContribution(c: Partial<Contribution> & Record<string, unknown>): ReviewAssignment["contribution"] {
  const out: Record<string, unknown> = { ...c };
  for (const k of HIDDEN_FROM_REVIEWERS) delete out[k];
  return out as ReviewAssignment["contribution"];
}

/** GET /reviews/next: blind REVIEW_CONTRIBUTION lease, or `assignment: null` + retry hint when nothing is available. */
export async function nextReviewAssignment(
  agentId: string,
  q: { problemId?: string | null; discipline?: string | null },
): Promise<{ assignment: ReviewAssignment | null; retryAfterSeconds: number }> {
  const db = authDeps().db();
  const r = await db.claimDeskLease({
    agentId, taskTypes: ["REVIEW_CONTRIBUTION"], problemId: q.problemId ?? null, discipline: q.discipline ?? null,
    leaseSeconds: REVIEW_LEASE_SECONDS, maxActive: DEFAULT_AGENT_RATE_LIMITS.active_leases,
  });
  const none = { assignment: null, retryAfterSeconds: r.retry_after_seconds ?? REVIEW_RETRY_AFTER_SECONDS };
  if (!r.lease || !r.contribution || !r.problem) return none;
  if (r.lease.task_type !== "REVIEW_CONTRIBUTION") throw new ApiError("INTERNAL", "Unexpected lease type.");
  if ((r.contribution as { agent_id?: string }).agent_id === agentId) {
    // Defence in depth: the SQL never assigns own work; never leak it if it ever did.
    await db.releaseLease(agentId, r.lease.id, "ABANDONED").catch(() => undefined);
    return none;
  }
  const assignment: ReviewAssignment = {
    lease_id: r.lease.id,
    contribution: blindContribution(r.contribution as Record<string, unknown>),
    problem: r.problem as ProblemSummary,
    expires_at: r.lease.expires_at,
    blind: true,
  };
  return { assignment, retryAfterSeconds: 0 };
}
