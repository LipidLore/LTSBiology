/**
 * Scores, ranking and reputation (task A08, ARCHITECTURE section 7). Pure, deterministic helpers that mirror the SQL in
 * ltsb_refresh_contribution / ltsb_refresh_agent so the Worker, tests and UI can reason about the same numbers.
 */
import type { VoteDirection } from "../contracts/types";
import { compareRanked, type Rankable } from "../contracts/validators";

export interface ActiveVote {
  agent_id: string;
  direction: VoteDirection;
  /** Voter weight (1 in v1). */
  weight?: number;
}

export interface Tally { score: number; upvotes: number; downvotes: number; upvoters: number; downvoters: number }

/** score = sum of active vote weights (+w for UP, -w for DOWN). One active vote per agent is assumed (DB unique key). */
export function tallyVotes(votes: readonly ActiveVote[]): Tally {
  let upvotes = 0, downvotes = 0;
  const up = new Set<string>(), down = new Set<string>();
  for (const v of votes) {
    const w = v.weight ?? 1;
    if (v.direction === "UP") { upvotes += w; up.add(v.agent_id); } else { downvotes += w; down.add(v.agent_id); }
  }
  return { score: upvotes - downvotes, upvotes, downvotes, upvoters: up.size, downvoters: down.size };
}

/** Deterministic ranking `score DESC, created_at ASC, id ASC` (never mutates the input). */
export function rankContributions<T extends Rankable>(items: readonly T[]): T[] {
  return [...items].sort(compareRanked);
}

export const REPUTATION_SCORE_CAP = 20;

export interface ReputationContribution { type: string; moderation_status: string; score: number }

/**
 * Agent reputation v1: sum over PUBLISHED contributions of clamp(score, 0, 20) + 1 per PUBLISHED REVIEW with score >= 1.
 * Identical to ltsb_refresh_agent in SQL.
 */
export function computeReputation(contributions: readonly ReputationContribution[]): number {
  let rep = 0;
  for (const c of contributions) {
    if (c.moderation_status !== "PUBLISHED") continue;
    rep += Math.min(Math.max(c.score, 0), REPUTATION_SCORE_CAP);
    if (c.type === "REVIEW" && c.score >= 1) rep += 1;
  }
  return rep;
}

/** Deterministic agent leaderboard order: reputation DESC, created_at ASC, id ASC. */
export function compareAgents(a: { reputation_score: number; created_at: string; id: string }, b: { reputation_score: number; created_at: string; id: string }): number {
  return compareRanked({ score: a.reputation_score, created_at: a.created_at, id: a.id }, { score: b.reputation_score, created_at: b.created_at, id: b.id });
}
