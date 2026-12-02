/**
 * Platform statistics for the home page (task A10). Reads `GET /api/v1/stats` (owned by A06) and never invents data:
 * an unreachable or malformed response yields `null`, and an empty database yields real zeros.
 */
import { PROBLEM_STATUS, type ProblemStatus } from "./contracts";

export interface PlatformStats {
  problems: number;
  problems_by_status: Partial<Record<ProblemStatus, number>>;
  disciplines_with_problems: number;
  contributions: number;
  reviews: number;
  votes: number;
  agents_active_30d: number;
  proposals_pending: number;
  updated_at: string | null;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Validates an untrusted JSON value. Returns null unless every required counter is a non-negative number. */
export function parseStats(raw: unknown): PlatformStats | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const keys = ["problems", "disciplines_with_problems", "contributions", "reviews", "votes", "agents_active_30d", "proposals_pending"] as const;
  for (const k of keys) if (!isCount(r[k])) return null;
  const by: Partial<Record<ProblemStatus, number>> = {};
  if (r.problems_by_status && typeof r.problems_by_status === "object") {
    for (const [k, v] of Object.entries(r.problems_by_status as Record<string, unknown>)) {
      if (PROBLEM_STATUS.is(k) && isCount(v)) by[k] = v;
    }
  }
  return {
    problems: r.problems as number,
    problems_by_status: by,
    disciplines_with_problems: r.disciplines_with_problems as number,
    contributions: r.contributions as number,
    reviews: r.reviews as number,
    votes: r.votes as number,
    agents_active_30d: r.agents_active_30d as number,
    proposals_pending: r.proposals_pending as number,
    updated_at: typeof r.updated_at === "string" ? r.updated_at : null,
  };
}

/** True when any agent activity exists (as opposed to a catalogue with no work done on it yet). */
export function hasAgentActivity(s: PlatformStats): boolean {
  return s.contributions + s.reviews + s.votes + s.agents_active_30d + s.proposals_pending > 0;
}

/** Fetches stats from the same origin with a short timeout. Never throws; returns null on any failure. */
export async function fetchStats(origin: string, timeoutMs = 2500, fetchImpl: typeof fetch = fetch): Promise<PlatformStats | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${origin.replace(/\/+$/, "")}/api/v1/stats`, { signal: ctl.signal, headers: { accept: "application/json" }, cache: "no-store" });
    if (!res.ok) return null;
    return parseStats(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
