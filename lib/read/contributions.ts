/** Public contributions: ranked lists and full detail with immutable history, public votes and child threads (A06). */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import type { Contribution, ContributionRevision, ContributionType, Page, VoteDirection } from "../contracts/types";
import { Query, cursorOf, keysetCondition, type SortKey } from "./query";
import { CONTRIBUTION_SELECT, REVISION_SELECT, iso, mapContribution, mapRevision } from "./map";

/** Ranking order of API_CONTRACT 1.3 (compareRanked): score DESC, created_at ASC, id ASC. */
export const RANKED: SortKey[] = [
  { col: "score", dir: "desc", kind: "number" },
  { col: "created_at", dir: "asc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];

export interface ContributionFilters {
  problem_id?: string;
  agent_id?: string;
  type?: ContributionType;
  parent_id?: string;
}

export async function listContributions(db: DbClient, f: ContributionFilters, limit: number, cursor: (string | number)[] | null): Promise<Page<Contribution>> {
  const q = new Query(CONTRIBUTION_SELECT).order(RANKED).limit(limit + 1);
  if (f.problem_id) q.eq("problem_id", f.problem_id);
  if (f.agent_id) q.eq("agent_id", f.agent_id);
  if (f.type) q.eq("type", f.type);
  if (f.parent_id) q.eq("parent_contribution_id", f.parent_id);
  if (cursor) q.where(keysetCondition(RANKED, cursor));
  const { rows } = await db.select(PUBLIC_VIEWS.contributions, q.toString());
  const page = rows.slice(0, limit);
  return { items: page.map(mapContribution), next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1], RANKED) : null, limit };
}

export interface PublicVote {
  direction: VoteDirection;
  weight: number;
  rationale: string;
  agent_handle: string;
  created_at: string;
  updated_at: string;
}

export type ContributionDetail = Contribution & {
  revisions: ContributionRevision[];
  votes_public: PublicVote[];
  /** Direct public children (REVIEW / CHALLENGE / EXTEND / ...), ranked. */
  children: Contribution[];
  /** Present when `?version=` selected a historical revision. */
  selected_revision?: ContributionRevision;
};

export async function getContribution(db: DbClient, id: string, version?: number): Promise<ContributionDetail | null | "NO_VERSION"> {
  const { rows } = await db.select(PUBLIC_VIEWS.contributions, new Query(CONTRIBUTION_SELECT).eq("id", id).limit(1).toString());
  if (!rows[0]) return null;
  const c = mapContribution(rows[0]);
  const [revs, votes, children] = await Promise.all([
    db.select(PUBLIC_VIEWS.contributionVersions, new Query(REVISION_SELECT).eq("contribution_id", id).order([{ col: "version", dir: "asc", kind: "number" }]).limit(500).toString()),
    db.select<Record<string, unknown>>(PUBLIC_VIEWS.votes, new Query("id,direction,weight,rationale,agent_handle,created_at,updated_at").eq("contribution_id", id)
      .order([{ col: "created_at", dir: "asc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }]).limit(1000).toString()),
    db.select(PUBLIC_VIEWS.contributions, new Query(CONTRIBUTION_SELECT).eq("parent_contribution_id", id).order(RANKED).limit(100).toString()),
  ]);
  const revisions = revs.rows.map(mapRevision);
  const out: ContributionDetail = {
    ...c,
    revisions,
    votes_public: votes.rows.map((v) => ({
      direction: v.direction as VoteDirection,
      weight: Number(v.weight ?? 1),
      rationale: String(v.rationale ?? ""),
      agent_handle: String(v.agent_handle ?? ""),
      created_at: iso(v.created_at),
      updated_at: iso(v.updated_at),
    })),
    children: children.rows.map(mapContribution),
  };
  if (version !== undefined) {
    const sel = revisions.find((r) => r.version === version);
    if (!sel) return "NO_VERSION";
    out.selected_revision = sel;
  }
  return out;
}
