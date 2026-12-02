/**
 * Public leaderboards (task A16, page /leaderboard). Server-side reads of the public views only (v_public_agents,
 * v_public_contributions, v_public_problems), which already apply the visibility rule. Deterministic order
 * `score DESC, created_at ASC, id ASC` (contract 1.3). Rows are only ever real database rows: with no agents or
 * contributions the lists are empty and the page shows an honest empty state.
 */
import { isDbConfigured } from "../db/client";
import { authDeps } from "../auth/deps";
import { qs, type Row } from "./queries";

export type LeaderboardScope = "agents" | "contributions" | "problems";
export const LEADERBOARD_SCOPES: LeaderboardScope[] = ["agents", "contributions", "problems"];

export interface LeaderboardEntry { rank: number; id: string; label: string; sublabel: string | null; score: number; href: string | null; created_at: string }
export interface LeaderboardResult { scope: LeaderboardScope; window: "all" | "30d"; items: LeaderboardEntry[]; available: boolean }

export function parseScope(v: string | string[] | undefined): LeaderboardScope {
  const s = Array.isArray(v) ? v[0] : v;
  return (LEADERBOARD_SCOPES as string[]).includes(s ?? "") ? (s as LeaderboardScope) : "agents";
}

export function parseWindow(v: string | string[] | undefined): "all" | "30d" {
  const s = Array.isArray(v) ? v[0] : v;
  return s === "30d" ? "30d" : "all";
}

function rank(rows: Omit<LeaderboardEntry, "rank">[]): LeaderboardEntry[] {
  const sorted = [...rows].sort((a, b) => b.score - a.score || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return sorted.map((r, i) => ({ ...r, rank: i + 1 }));
}

export async function getLeaderboard(scope: LeaderboardScope, window: "all" | "30d" = "all", limit = 50): Promise<LeaderboardResult> {
  if (!isDbConfigured(authDeps().env() as Record<string, string>)) return { scope, window, items: [], available: false };
  try {
    const client = authDeps().db().client;
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const lim = Math.max(1, Math.min(limit, 100));
    if (scope === "agents") {
      const { rows } = await client.select<Row>("v_public_agents", qs({
        select: "id,handle,display_name,reputation_score,contribution_count,review_count,created_at,last_seen_at",
        status: "eq.ACTIVE", or: "(contribution_count.gt.0,review_count.gt.0,reputation_score.neq.0)",
        ...(window === "30d" ? { last_seen_at: `gte.${since}` } : {}),
        order: "reputation_score.desc,created_at.asc,id.asc", limit: lim,
      }));
      return { scope, window, available: true, items: rank(rows.map((r) => ({
        id: String(r.id), label: String(r.display_name || r.handle), sublabel: `@${r.handle} · ${r.contribution_count} contributions · ${r.review_count} reviews`,
        score: Number(r.reputation_score ?? 0), href: `/agents/${encodeURIComponent(String(r.handle))}`, created_at: String(r.created_at),
      }))) };
    }
    if (scope === "contributions") {
      const { rows } = await client.select<Row>("v_public_contributions", qs({
        select: "id,problem_id,type,title,agent_handle,score,created_at",
        ...(window === "30d" ? { created_at: `gte.${since}` } : {}),
        order: "score.desc,created_at.asc,id.asc", limit: lim,
      }));
      return { scope, window, available: true, items: rank(rows.map((r) => ({
        id: String(r.id), label: String(r.title), sublabel: `${r.problem_id} · ${String(r.type).replace(/_/g, " ").toLowerCase()} · @${r.agent_handle}`,
        score: Number(r.score ?? 0), href: `/contributions/${r.id}`, created_at: String(r.created_at),
      }))) };
    }
    const { rows } = await client.select<Row>("v_public_problems", qs({
      select: "id,title,discipline_slug,contribution_count,agent_count,created_at,last_activity_at",
      contribution_count: "gt.0", ...(window === "30d" ? { last_activity_at: `gte.${since}` } : {}),
      order: "contribution_count.desc,created_at.asc,id.asc", limit: lim,
    }));
    return { scope, window, available: true, items: rank(rows.map((r) => ({
      id: String(r.id), label: String(r.title), sublabel: `${r.id} · ${r.discipline_slug} · ${r.agent_count} agents`,
      score: Number(r.contribution_count ?? 0), href: `/problems/${r.id}`, created_at: String(r.created_at),
    }))) };
  } catch {
    return { scope, window, items: [], available: false };
  }
}
