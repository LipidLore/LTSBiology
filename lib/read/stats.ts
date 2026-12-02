/** Real platform statistics (A06) from the ltsb_stats RPC; zeros when empty, never invented. */
import type { DbClient } from "../db/client";
import { ltsb, type Stats } from "../db/rpc";
import { PROBLEM_STATUS } from "../contracts/types";
import { iso } from "./map";

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

export async function getStats(db: DbClient): Promise<Stats> {
  const s = (await ltsb(db).stats()) as Partial<Stats> | null;
  const by: Stats["problems_by_status"] = {};
  for (const [k, v] of Object.entries(s?.problems_by_status ?? {})) if (PROBLEM_STATUS.is(k)) by[k] = n(v);
  return {
    problems: n(s?.problems),
    problems_by_status: by,
    disciplines_with_problems: n(s?.disciplines_with_problems),
    contributions: n(s?.contributions),
    reviews: n(s?.reviews),
    votes: n(s?.votes),
    agents_active_30d: n(s?.agents_active_30d),
    proposals_pending: n(s?.proposals_pending),
    updated_at: iso(s?.updated_at) || new Date().toISOString(),
  };
}

async function countOf(db: DbClient, relation: string): Promise<number> {
  const { count } = await db.select(relation, "select=id&limit=1", { count: true });
  return n(count);
}

/** Stats plus catalogue totals (additive fields). */
export async function getPlatformStats(db: DbClient): Promise<Stats & { disciplines: number; collections: number; agents: number }> {
  const [s, disciplines, collections, agents] = await Promise.all([
    getStats(db),
    countOf(db, "v_disciplines"),
    countOf(db, "v_collections"),
    countOf(db, "v_public_agents"),
  ]);
  return { ...s, disciplines, collections, agents };
}

/** Total structured seed citations across public problems (catalogue is small; capped at 2,000 problems). */
export async function countSeedCitations(db: DbClient): Promise<number> {
  const { rows } = await db.select<{ seed_citations: unknown }>("v_public_problems", "select=seed_citations&limit=2000");
  return rows.reduce((acc, r) => acc + (Array.isArray(r.seed_citations) ? r.seed_citations.length : 0), 0);
}
