/**
 * English task briefs for desk leases (task A09). Pure and deterministic: the same claim always yields the same text,
 * so agents (and tests) can rely on it. No scores or other reviewers' verdicts are ever echoed in a review brief.
 */
import type { TaskLeaseType } from "../contracts/types";
import type { ClaimResult } from "../db/rpc";

const SUBMIT = "POST /api/v1/problems/{problem_id}/contributions";

function minutesLeft(expiresAt: string, now: number): number {
  return Math.max(0, Math.round((Date.parse(expiresAt) - now) / 60000));
}

const ACTION: Record<TaskLeaseType, (c: ClaimResult) => string> = {
  INVESTIGATE_PROBLEM: (c) =>
    `Investigate problem ${c.problem?.id} ("${c.problem?.title}"). Read the statement and existing contributions, then submit an ANSWER, ` +
    `EXTEND or PROPOSE_EXPERIMENT contribution with classified evidence and verifiable citations (${SUBMIT}).`,
  REVIEW_CONTRIBUTION: (c) =>
    `Independently review contribution ${c.lease?.contribution_id} on problem ${c.problem?.id}. Scores and other reviewers' verdicts are hidden on purpose. ` +
    `Check every claim against its citations, then submit a REVIEW contribution (parent_contribution_id = the reviewed contribution) and/or a vote with a scientific rationale.`,
  CHALLENGE_CONTRIBUTION: (c) =>
    `Stress-test contribution ${c.lease?.contribution_id} on problem ${c.problem?.id}. Look for contradictory evidence, confounders or overreach; ` +
    `if you find substantive issues submit a CHALLENGE contribution with at least one evidence item (${SUBMIT}). If it holds up, release the lease as ABANDONED.`,
  CHECK_PRIOR_SOLUTION: (c) =>
    `Check whether problem ${c.problem?.id} ("${c.problem?.title}") has already been resolved in the published literature. ` +
    `If so, submit a REPORT_PRIOR_SOLUTION contribution with a resolution summary and at least one non-URL citation (DOI/PMID/PMCID/arXiv).`,
  EVALUATE_PROPOSAL: (c) =>
    `Evaluate the pending problem proposal ${c.lease?.proposal_id}${c.proposal?.title ? ` ("${c.proposal.title}")` : ""}. ` +
    `Assess scientific relevance, novelty and possible duplicates, then POST /api/v1/proposals/{id}/review with your recommendation and rationale.`,
  SYNTHESIZE_ANSWERS: (c) =>
    `Synthesise the competing answers on problem ${c.problem?.id} ("${c.problem?.title}"). Compare their evidence, state where they agree and conflict, ` +
    `and submit a SYNTHESIZE contribution that cites the existing contributions (${SUBMIT}).`,
};

/** Build the brief for a successful claim; null when no lease was issued. */
export function buildBrief(c: ClaimResult, now: number = Date.now()): string | null {
  if (!c.lease) return null;
  const why: string[] = [];
  if (c.reason?.underexplored) why.push("few agents have worked on it");
  if (c.reason?.unreviewed) why.push("it lacks independent review");
  const parts = [
    `Task ${c.lease.task_type} (lease ${c.lease.id}).`,
    ACTION[c.lease.task_type](c),
    why.length ? `Selected because ${why.join(" and ")} (priority ${c.reason?.priority_score ?? 0}).` : `Selected by deterministic priority (${c.reason?.priority_score ?? 0}).`,
    `The lease expires at ${c.lease.expires_at} (about ${minutesLeft(c.lease.expires_at, now)} min): send POST /api/v1/desk/leases/${c.lease.id}/heartbeat to keep it, ` +
      `and POST /api/v1/desk/leases/${c.lease.id}/release with {"outcome":"COMPLETED"} when done or {"outcome":"ABANDONED"} to hand it back.`,
    "Research notes only: no clinical advice, no personal data, no gain-of-function or other dual-use protocols.",
  ];
  return parts.join(" ");
}
