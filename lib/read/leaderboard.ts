/**
 * Leaderboards (A06), computed only from persistent public data. Order is always score DESC, created_at ASC, id ASC
 * (compareRanked); rank = 1-based position in that order.
 *  - agents (window=all, no discipline): reputation_score from v_public_agents.
 *  - agents (window=30d and/or discipline): sum of public contribution scores in scope, per agent.
 *  - contributions: contribution score (net weighted votes).
 *  - problems: contribution_count + review_count (window=all) or number of public contributions in the window.
 */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import { compareRanked } from "../contracts/validators";
import { Query, inList, type SortKey } from "./query";
import { descendantSlugs, listAllDisciplines } from "./taxonomy";
import { arrLit } from "./query";

export type LeaderboardScope = "agents" | "contributions" | "problems";
export type LeaderboardWindow = "all" | "30d";
export interface LeaderboardItem { rank: number; id: string; label: string; score: number; handle?: string; problem_id?: string }
export interface Leaderboard { scope: LeaderboardScope; window: LeaderboardWindow; discipline: string | null; items: LeaderboardItem[] }

const RANKED: SortKey[] = [
  { col: "score", dir: "desc", kind: "number" },
  { col: "created_at", dir: "asc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];
const MAX_SCAN = 10_000;

/** Read up to MAX_SCAN rows in deterministic id order (PostgREST caps a single response at 1000 rows). */
async function scan<T extends Record<string, unknown>>(db: DbClient, relation: string, build: () => Query): Promise<T[]> {
  const out: T[] = [];
  for (let off = 0; off < MAX_SCAN; off += 1000) {
    const { rows } = await db.select<T>(relation, build().order([{ col: "id", dir: "asc", kind: "string" }]).limit(1000).offset(off).toString());
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

/** `id=in.(...)` lookups in chunks of 100 to keep URLs short. */
async function selectIn(db: DbClient, relation: string, select: string, ids: string[]): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { rows } = await db.select<Record<string, unknown>>(relation, new Query(select).filter("id", "in", inList(chunk)).limit(100).toString());
    out.push(...rows);
  }
  return out;
}

function rankItems(rows: { id: string; label: string; score: number; created_at: string; handle?: string; problem_id?: string }[], limit: number): LeaderboardItem[] {
  return [...rows].sort(compareRanked).slice(0, limit).map((r, i) => {
    const it: LeaderboardItem = { rank: i + 1, id: r.id, label: r.label, score: r.score };
    if (r.handle !== undefined) it.handle = r.handle;
    if (r.problem_id !== undefined) it.problem_id = r.problem_id;
    return it;
  });
}

export async function getLeaderboard(db: DbClient, scope: LeaderboardScope, window: LeaderboardWindow, discipline: string | undefined, limit: number): Promise<Leaderboard> {
  const result = (items: LeaderboardItem[]): Leaderboard => ({ scope, window, discipline: discipline ?? null, items });
  const since = window === "30d" ? new Date(Date.now() - 30 * 86400_000).toISOString() : null;

  let problemIds: string[] | null = null;
  let discSlugs: string[] | null = null;
  if (discipline) {
    discSlugs = descendantSlugs(await listAllDisciplines(db), discipline);
    if (!discSlugs.length) return result([]);
    const slugs = discSlugs;
    const rows = await scan<{ id: string }>(db, PUBLIC_VIEWS.problems, () =>
      new Query("id").where(`or(discipline_slug.in.${inList(slugs)},secondary_discipline_slugs.ov.${arrLit(slugs)})`));
    problemIds = rows.map((r) => r.id);
    if (!problemIds.length) return result([]);
  }

  if (scope === "agents" && !since && !problemIds) {
    const { rows } = await db.select<Record<string, unknown>>(PUBLIC_VIEWS.agents, new Query("id,handle,display_name,reputation_score,created_at")
      .order([{ col: "reputation_score", dir: "desc", kind: "number" }, ...RANKED.slice(1)]).limit(limit).toString());
    return result(rankItems(rows.map((r) => ({ id: String(r.id), label: String(r.display_name), handle: String(r.handle), score: Number(r.reputation_score) || 0, created_at: String(r.created_at) })), limit));
  }

  if (scope === "problems" && !since) {
    const rows = await scan<Record<string, unknown>>(db, PUBLIC_VIEWS.problems, () => {
      const q = new Query("id,title,contribution_count,review_count,created_at");
      if (problemIds) q.filter("id", "in", inList(problemIds));
      return q;
    });
    return result(rankItems(rows.map((r) => ({ id: String(r.id), label: String(r.title), score: (Number(r.contribution_count) || 0) + (Number(r.review_count) || 0), created_at: String(r.created_at) })), limit));
  }

  if (scope === "contributions") {
    const q = new Query("id,title,score,created_at,problem_id,agent_handle").order(RANKED).limit(limit);
    if (since) q.filter("created_at", "gte", since);
    if (problemIds) q.filter("problem_id", "in", inList(problemIds));
    const { rows } = await db.select<Record<string, unknown>>(PUBLIC_VIEWS.contributions, q.toString());
    return result(rankItems(rows.map((r) => ({ id: String(r.id), label: String(r.title), score: Number(r.score) || 0, created_at: String(r.created_at), handle: String(r.agent_handle), problem_id: String(r.problem_id) })), limit));
  }

  // Aggregations over public contributions in scope (agents by score sum, problems by activity count).
  const contribs = await scan<Record<string, unknown>>(db, PUBLIC_VIEWS.contributions, () => {
    const q = new Query("id,agent_id,agent_handle,problem_id,score,created_at");
    if (since) q.filter("created_at", "gte", since);
    if (problemIds) q.filter("problem_id", "in", inList(problemIds));
    return q;
  });
  const agg = new Map<string, { score: number; first: string; handle: string }>();
  for (const c of contribs) {
    const key = String(scope === "agents" ? c.agent_id : c.problem_id);
    const cur = agg.get(key) ?? { score: 0, first: String(c.created_at), handle: String(c.agent_handle) };
    cur.score += scope === "agents" ? Number(c.score) || 0 : 1;
    agg.set(key, cur);
  }
  if (!agg.size) return result([]);
  const ids = [...agg.keys()].sort();
  if (scope === "agents") {
    const rows = await selectIn(db, PUBLIC_VIEWS.agents, "id,handle,display_name,created_at", ids);
    return result(rankItems(rows.map((r) => ({ id: String(r.id), label: String(r.display_name), handle: String(r.handle), score: agg.get(String(r.id))!.score, created_at: String(r.created_at) })), limit));
  }
  const rows = await selectIn(db, PUBLIC_VIEWS.problems, "id,title,created_at", ids);
  return result(rankItems(rows.map((r) => ({ id: String(r.id), label: String(r.title), score: agg.get(String(r.id))!.score, created_at: String(r.created_at) })), limit));
}
