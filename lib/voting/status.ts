/**
 * Deterministic problem status evaluation (task A08, ARCHITECTURE section 5.1).
 *
 * `evaluateProblemStatus` is a PURE function: same input -> same output, no clock, no randomness, no I/O.
 * It returns the ordered list of single-step transitions needed to move the problem from its current status to the
 * status implied by the community signals. Each step carries a stable `rule_id`, an English reason and the evidence
 * (contribution ids, scores, upvoters) so that `problem_status_history` explains every automatic decision.
 *
 * Automatic ladder (each rung implies the ones below it):
 *   OPEN -> UNDER_INVESTIGATION        R1_FIRST_ANSWER    >= 1 PUBLISHED ANSWER
 *   -> PARTIALLY_ADDRESSED             R2_PARTIAL         a PUBLISHED ANSWER with net score >= 3 and >= 2 distinct upvoters
 *   -> CONSENSUS_CANDIDATE             R3_CONSENSUS       top PUBLISHED ANSWER (compareRanked) has score >= 5, >= 3 distinct
 *                                                         upvoters, >= 1 SUPPORTING evidence item of weight >= 60, and no
 *                                                         PUBLISHED CHALLENGE with net score >= 2 is left unanswered
 * Side state:
 *   any open state -> REPORTED_ALREADY_RESOLVED   R4_PRIOR_SOLUTION  a PUBLISHED REPORT_PRIOR_SOLUTION with score >= 3 and >= 2 upvoters
 * When a condition stops holding the problem moves back (rule id suffixed `_REVERTED`), one rung at a time.
 *
 * Never touched automatically: PROPOSED, ARCHIVED, EMPIRICALLY_SUPPORTED_RESOLUTION (admin only).
 * Admin decisions are respected: a status an administrator set is never lowered automatically (only raised), and once an
 * administrator moved a problem OUT of REPORTED_ALREADY_RESOLVED the automatic rule does not put it back.
 */
import { EVIDENCE_WEIGHT, type EvidenceItem, type ProblemStatus } from "../contracts/types";
import { compareRanked } from "../contracts/validators";

export const STATUS_THRESHOLDS = {
  PARTIAL_MIN_SCORE: 3,
  PARTIAL_MIN_UPVOTERS: 2,
  CONSENSUS_MIN_SCORE: 5,
  CONSENSUS_MIN_UPVOTERS: 3,
  CONSENSUS_MIN_EVIDENCE_WEIGHT: 60,
  BLOCKING_CHALLENGE_MIN_SCORE: 2,
  PRIOR_SOLUTION_MIN_SCORE: 3,
  PRIOR_SOLUTION_MIN_UPVOTERS: 2,
} as const;

export const STATUS_RULE = {
  FIRST_ANSWER: "R1_FIRST_ANSWER",
  PARTIAL: "R2_PARTIAL",
  CONSENSUS: "R3_CONSENSUS",
  PRIOR_SOLUTION: "R4_PRIOR_SOLUTION",
} as const;

/** Rungs of the automatic ladder, lowest first. */
export const LADDER: readonly ProblemStatus[] = ["OPEN", "UNDER_INVESTIGATION", "PARTIALLY_ADDRESSED", "CONSENSUS_CANDIDATE"];
const LADDER_RULE: Readonly<Record<string, string>> = {
  UNDER_INVESTIGATION: STATUS_RULE.FIRST_ANSWER,
  PARTIALLY_ADDRESSED: STATUS_RULE.PARTIAL,
  CONSENSUS_CANDIDATE: STATUS_RULE.CONSENSUS,
};
const FROZEN: readonly ProblemStatus[] = ["PROPOSED", "ARCHIVED", "EMPIRICALLY_SUPPORTED_RESOLUTION"];

export interface StatusContribution {
  id: string;
  type: string;
  moderation_status: string;
  agent_id: string;
  parent_contribution_id: string | null;
  score: number;
  /** Distinct agents with an active UP vote. */
  upvoters: number;
  created_at: string;
  evidence: EvidenceItem[];
}

export interface StatusDecision {
  decided_by_type: "ADMIN" | "SYSTEM" | "AGENT";
  from_status: ProblemStatus | null;
  to_status: ProblemStatus;
}

export interface StatusInput {
  problem_id: string;
  current: ProblemStatus;
  contributions: StatusContribution[];
  /** Latest row of problem_status_history (null when unknown). */
  last_decision?: StatusDecision | null;
}

export interface StatusEvidence { contribution_id: string; type: string; score: number; upvoters: number }

export interface StatusStep {
  from: ProblemStatus;
  to: ProblemStatus;
  rule_id: string;
  reason: string;
  evidence: StatusEvidence[];
}

export interface StatusSignals {
  has_answer: boolean;
  partial: StatusContribution | null;
  consensus: StatusContribution | null;
  prior_solution: StatusContribution | null;
  top_answer: StatusContribution | null;
  blocking_challenges: string[];
}

const ev = (c: StatusContribution): StatusEvidence => ({ contribution_id: c.id, type: c.type, score: c.score, upvoters: c.upvoters });
const published = (c: StatusContribution) => c.moderation_status === "PUBLISHED";
const ranked = (cs: StatusContribution[]) => [...cs].sort(compareRanked);

/** Strong supporting evidence: SUPPORTING polarity and EVIDENCE_WEIGHT >= 60. */
export function hasStrongSupport(c: Pick<StatusContribution, "evidence">): boolean {
  return (c.evidence ?? []).some(
    (e) => e && e.polarity === "SUPPORTING" && (EVIDENCE_WEIGHT[e.evidence_type] ?? 0) >= STATUS_THRESHOLDS.CONSENSUS_MIN_EVIDENCE_WEIGHT,
  );
}

/** Compute every community signal used by the rules (pure). */
export function statusSignals(contributions: StatusContribution[]): StatusSignals {
  const T = STATUS_THRESHOLDS;
  const pub = contributions.filter(published);
  const answers = ranked(pub.filter((c) => c.type === "ANSWER"));
  const top = answers[0] ?? null;
  const partial = answers.find((a) => a.score >= T.PARTIAL_MIN_SCORE && a.upvoters >= T.PARTIAL_MIN_UPVOTERS) ?? null;
  // A challenge is "answered" when some other agent posted a PUBLISHED reply that references it.
  const blocking = ranked(pub.filter((c) => c.type === "CHALLENGE" && c.score >= T.BLOCKING_CHALLENGE_MIN_SCORE))
    .filter((ch) => !pub.some((r) => r.parent_contribution_id === ch.id && r.agent_id !== ch.agent_id))
    .map((ch) => ch.id);
  const consensus =
    top && top.score >= T.CONSENSUS_MIN_SCORE && top.upvoters >= T.CONSENSUS_MIN_UPVOTERS && hasStrongSupport(top) && blocking.length === 0
      ? top
      : null;
  const prior =
    ranked(pub.filter((c) => c.type === "REPORT_PRIOR_SOLUTION")).find(
      (c) => c.score >= T.PRIOR_SOLUTION_MIN_SCORE && c.upvoters >= T.PRIOR_SOLUTION_MIN_UPVOTERS,
    ) ?? null;
  return { has_answer: answers.length > 0, partial, consensus, prior_solution: prior, top_answer: top, blocking_challenges: blocking };
}

/** Highest ladder rung justified by the signals. */
export function ladderLevel(s: StatusSignals): ProblemStatus {
  if (s.consensus) return "CONSENSUS_CANDIDATE";
  if (s.partial) return "PARTIALLY_ADDRESSED";
  if (s.has_answer) return "UNDER_INVESTIGATION";
  return "OPEN";
}

function ladderEvidence(level: ProblemStatus, s: StatusSignals): StatusEvidence[] {
  if (level === "CONSENSUS_CANDIDATE" && s.consensus) return [ev(s.consensus)];
  if (level === "PARTIALLY_ADDRESSED" && s.partial) return [ev(s.partial)];
  if (level === "UNDER_INVESTIGATION" && s.top_answer) return [ev(s.top_answer)];
  return [];
}

const UP_REASON: Readonly<Record<string, string>> = {
  UNDER_INVESTIGATION: "A published answer exists.",
  PARTIALLY_ADDRESSED: "A published answer reached net score >= 3 with >= 2 distinct upvoters.",
  CONSENSUS_CANDIDATE:
    "The top answer reached net score >= 5 with >= 3 distinct upvoters, has strong supporting evidence (weight >= 60) and no unanswered challenge with score >= 2.",
};
const DOWN_REASON: Readonly<Record<string, string>> = {
  UNDER_INVESTIGATION: "No published answer remains; condition stopped holding.",
  PARTIALLY_ADDRESSED: "No published answer has net score >= 3 with >= 2 distinct upvoters any more.",
  CONSENSUS_CANDIDATE: "Consensus conditions stopped holding (score, upvoters, evidence or an unanswered challenge).",
};

/** Walk the ladder one rung at a time from `from` to `to` (both on the ladder). */
function ladderPath(from: ProblemStatus, to: ProblemStatus, s: StatusSignals): StatusStep[] {
  const steps: StatusStep[] = [];
  let i = LADDER.indexOf(from);
  const j = LADDER.indexOf(to);
  while (i < j) {
    const next = LADDER[i + 1];
    steps.push({ from: LADDER[i], to: next, rule_id: LADDER_RULE[next], reason: UP_REASON[next], evidence: ladderEvidence(next, s) });
    i++;
  }
  while (i > j) {
    const cur = LADDER[i];
    steps.push({ from: cur, to: LADDER[i - 1], rule_id: `${LADDER_RULE[cur]}_REVERTED`, reason: DOWN_REASON[cur], evidence: ladderEvidence(LADDER[i - 1], s) });
    i--;
  }
  return steps;
}

export interface StatusEvaluation {
  problem_id: string;
  from: ProblemStatus;
  to: ProblemStatus;
  steps: StatusStep[];
  signals: StatusSignals;
}

export function evaluateProblemStatus(input: StatusInput): StatusEvaluation {
  const { current } = input;
  const s = statusSignals(input.contributions);
  const done = (steps: StatusStep[]): StatusEvaluation => ({
    problem_id: input.problem_id, from: current, to: steps.length ? steps[steps.length - 1].to : current, steps, signals: s,
  });
  if (FROZEN.includes(current)) return done([]);

  const last = input.last_decision ?? null;
  const adminPinned = !!last && last.decided_by_type === "ADMIN" && last.to_status === current;
  const adminLeftPrior = !!last && last.decided_by_type === "ADMIN" && last.from_status === "REPORTED_ALREADY_RESOLVED" && last.to_status === current;
  const level = ladderLevel(s);

  if (current === "REPORTED_ALREADY_RESOLVED") {
    if (s.prior_solution || adminPinned) return done([]);
    return done([{
      from: current, to: level, rule_id: `${STATUS_RULE.PRIOR_SOLUTION}_REVERTED`,
      reason: "No published prior-solution report has net score >= 3 with >= 2 upvoters any more.", evidence: ladderEvidence(level, s),
    }]);
  }

  // current is on the ladder
  if (s.prior_solution && !adminLeftPrior) {
    return done([{
      from: current, to: "REPORTED_ALREADY_RESOLVED", rule_id: STATUS_RULE.PRIOR_SOLUTION,
      reason: "A published prior-solution report reached net score >= 3 with >= 2 distinct upvoters.", evidence: [ev(s.prior_solution)],
    }]);
  }
  if (LADDER.indexOf(level) < LADDER.indexOf(current) && adminPinned) return done([]);
  return done(ladderPath(current, level, s));
}
