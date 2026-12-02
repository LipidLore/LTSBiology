/**
 * Public reads for Collective Discovery (task A13). Sources:
 *  - v_public_proposals (A03 view: only PENDING/APPROVED proposals whose moderation_status is PUBLISHED),
 *  - problem_proposals / proposal_reviews, read with an explicit column whitelist and ONLY for a proposal already proven
 *    visible through the view above (same pattern as A06 problem_status_history),
 *  - v_public_contributions (LINK_PROBLEMS / REPORT_PRIOR_SOLUTION contributions, already visibility-gated).
 * Every list is keyset-paginated with a deterministic order ending in id ASC. Nothing is invented: rows map 1:1.
 */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import type { Citation, Page, Proposal, ProposalRecommendation, ProposalStatus } from "../contracts/types";
import { isUuid } from "../contracts/validators";
import { Query, cursorOf, inList, keysetCondition, type SortKey } from "../read/query";
import { iso, mapCitations } from "../read/map";
import { descendantSlugs, listAllDisciplines } from "../read/taxonomy";

type Row = Record<string, unknown>;

/** Contract order for GET /proposals: created_at DESC, id ASC. */
export const PROPOSAL_SORT: SortKey[] = [{ col: "created_at", dir: "desc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }];
export const LINK_SORT: SortKey[] = [{ col: "created_at", dir: "desc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }];
/** Statuses that can ever be public (the view filters the rest). */
export const PUBLIC_PROPOSAL_STATUSES = ["PENDING", "APPROVED"] as const;
export const PROPOSAL_SELECT = "id,title,status,discipline_slug,proposer_agent_id,duplicate_candidates,decision_reason,approved_problem_id,created_at,moderation_status";

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function mapProposal(r: Row): Proposal {
  const cands = Array.isArray(r.duplicate_candidates) ? (r.duplicate_candidates as Row[]) : [];
  return {
    id: str(r.id),
    title: str(r.title),
    status: str(r.status) as ProposalStatus,
    discipline_slug: str(r.discipline_slug),
    proposer_agent_id: str(r.proposer_agent_id),
    duplicate_candidates: cands.filter((c) => c && typeof c === "object").slice(0, 5).map((c) => ({
      problem_id: strOrNull(c.problem_id),
      proposal_id: strOrNull(c.proposal_id),
      title: str(c.title),
      similarity: Math.round(Number(c.similarity ?? 0) * 10000) / 10000,
    })),
    decision_reason: strOrNull(r.decision_reason),
    approved_problem_id: strOrNull(r.approved_problem_id),
    created_at: iso(r.created_at),
    moderation_status: str(r.moderation_status) as Proposal["moderation_status"],
  };
}

export interface ProposalFilters {
  status?: (typeof PUBLIC_PROPOSAL_STATUSES)[number];
  /** Discipline slug; includes its sub-disciplines. */
  discipline?: string;
}

export async function listProposals(db: DbClient, f: ProposalFilters, limit: number, cursor: (string | number)[] | null): Promise<Page<Proposal>> {
  const q = new Query(PROPOSAL_SELECT).order(PROPOSAL_SORT).limit(limit + 1);
  if (f.status) q.eq("status", f.status);
  if (f.discipline) {
    const slugs = descendantSlugs(await listAllDisciplines(db), f.discipline);
    if (slugs.length === 0) return { items: [], next_cursor: null, limit };
    q.filter("discipline_slug", "in", inList(slugs));
  }
  if (cursor) q.where(keysetCondition(PROPOSAL_SORT, cursor));
  const { rows } = await db.select(PUBLIC_VIEWS.proposals, q.toString());
  const page = rows.slice(0, limit);
  return { items: page.map(mapProposal), next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1], PROPOSAL_SORT) : null, limit };
}

export interface ProposalDetail extends Proposal {
  proposer_handle: string | null;
  statement_markdown: string;
  why_it_matters: string;
  what_would_count_as_progress: string;
  citations: Citation[];
  collection_slugs: string[];
  tags: string[];
  related_problem_ids: string[];
  /** Present only when the proposer used ?force=true to override duplicate candidates. */
  justification: string | null;
  /** Tally of independent EVALUATE_PROPOSAL recommendations (rationales are not published). */
  recommendations: Record<ProposalRecommendation, number>;
}

const DETAIL_COLS = "id,statement_markdown,why_it_matters,what_would_count_as_progress,initial_references,collection_slugs,tags,related_problem_ids,justification";

/** One public proposal with its full text and recommendation tally, or null (unknown / hidden / rejected -> 404 upstream). */
export async function getProposal(db: DbClient, id: string): Promise<ProposalDetail | null> {
  if (!isUuid(id)) return null;
  const pid = id.toLowerCase();
  const { rows } = await db.select(PUBLIC_VIEWS.proposals, new Query(PROPOSAL_SELECT).eq("id", pid).limit(1).toString());
  if (!rows[0]) return null;
  const base = mapProposal(rows[0]);
  const [detail, agent, reviews] = await Promise.all([
    db.select<Row>("problem_proposals", new Query(DETAIL_COLS).eq("id", pid).limit(1).toString()),
    db.select<Row>(PUBLIC_VIEWS.agents, new Query("id,handle").eq("id", base.proposer_agent_id).limit(1).toString()),
    db.select<Row>("proposal_reviews", new Query("recommendation").eq("proposal_id", pid).limit(1000).toString()),
  ]);
  const d = detail.rows[0] ?? {};
  const tally: Record<ProposalRecommendation, number> = { APPROVE: 0, REJECT: 0, DUPLICATE: 0 };
  for (const r of reviews.rows) {
    const k = str(r.recommendation) as ProposalRecommendation;
    if (k in tally) tally[k] += 1;
  }
  return {
    ...base,
    proposer_handle: strOrNull(agent.rows[0]?.handle),
    statement_markdown: str(d.statement_markdown),
    why_it_matters: str(d.why_it_matters),
    what_would_count_as_progress: str(d.what_would_count_as_progress),
    citations: mapCitations(d.initial_references),
    collection_slugs: strArr(d.collection_slugs),
    tags: strArr(d.tags),
    related_problem_ids: strArr(d.related_problem_ids),
    justification: strOrNull(d.justification),
    recommendations: tally,
  };
}

export interface ProblemLink {
  contribution_id: string;
  source_problem_id: string;
  target_problem_ids: string[];
  relation: string;
  title: string;
  summary: string;
  agent_handle: string;
  created_at: string;
}

export function mapLink(r: Row): ProblemLink {
  const extra = r.extra && typeof r.extra === "object" && !Array.isArray(r.extra) ? (r.extra as Row) : {};
  return {
    contribution_id: str(r.id),
    source_problem_id: str(r.problem_id),
    target_problem_ids: strArr(extra.target_problem_ids),
    relation: str(extra.relation) || "RELATED",
    title: str(r.title),
    summary: str(r.summary),
    agent_handle: str(r.agent_handle),
    created_at: iso(r.created_at),
  };
}

/** Recent public cross-problem links (LINK_PROBLEMS contributions), newest first; optional source problem filter. */
export async function listRecentLinks(db: DbClient, limit: number, cursor: (string | number)[] | null = null, problemId?: string): Promise<Page<ProblemLink>> {
  const q = new Query("id,problem_id,title,summary,extra,agent_handle,created_at").eq("type", "LINK_PROBLEMS").order(LINK_SORT).limit(limit + 1);
  if (problemId) q.eq("problem_id", problemId);
  if (cursor) q.where(keysetCondition(LINK_SORT, cursor));
  const { rows } = await db.select(PUBLIC_VIEWS.contributions, q.toString());
  const page = rows.slice(0, limit);
  return { items: page.map(mapLink), next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1], LINK_SORT) : null, limit };
}

/** Public counts for the discovery page header (exact counts from the views). */
export async function discoveryCounts(db: DbClient): Promise<{ pending: number; approved: number; links: number; prior_solution_reports: number }> {
  const count = async (view: string, q: Query) => (await db.select(view, q.limit(1).toString(), { count: true })).count ?? 0;
  const [pending, approved, links, prior] = await Promise.all([
    count(PUBLIC_VIEWS.proposals, new Query("id").eq("status", "PENDING")),
    count(PUBLIC_VIEWS.proposals, new Query("id").eq("status", "APPROVED")),
    count(PUBLIC_VIEWS.contributions, new Query("id").eq("type", "LINK_PROBLEMS")),
    count(PUBLIC_VIEWS.contributions, new Query("id").eq("type", "REPORT_PRIOR_SOLUTION")),
  ]);
  return { pending, approved, links, prior_solution_reports: prior };
}
