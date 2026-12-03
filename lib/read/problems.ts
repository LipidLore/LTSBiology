/** Public problems: list (filters, sorts, keyset pages) and detail (A06). Source: v_public_problems (PUBLISHED/FLAGGED, never PROPOSED). */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import type { Page, ProblemStatus } from "../contracts/types";
import { compareRanked } from "../contracts/validators";
import { Query, arrLit, cursorOf, inList, keysetCondition, lit, type SortKey } from "./query";
import {
  CONTRIBUTION_SELECT, PROBLEM_DETAIL_SELECT, PROBLEM_SUMMARY_SELECT, iso, mapContribution, mapProblem, mapProblemSummary,
  type ProblemOut, type ProblemSummaryOut,
} from "./map";
import { descendantSlugs, listAllDisciplines } from "./taxonomy";
import type { Contribution } from "../contracts/types";

const ID_ASC: SortKey = { col: "id", dir: "asc", kind: "string" };

/** Contract sorts (SORT_KEYS.problems) plus additive extensions; every one ends with id ASC. */
export const PROBLEM_SORTS = {
  updated_desc: [{ col: "updated_at", dir: "desc", kind: "string" }, ID_ASC],
  created_desc: [{ col: "created_at", dir: "desc", kind: "string" }, ID_ASC],
  activity_desc: [{ col: "last_activity_at", dir: "desc", kind: "string" }, ID_ASC],
  id_asc: [ID_ASC],
  // (ext) least-explored first / most-contributed first
  underexplored: [{ col: "contribution_count", dir: "asc", kind: "number" }, { col: "review_count", dir: "asc", kind: "number" }, ID_ASC],
  contributions_desc: [{ col: "contribution_count", dir: "desc", kind: "number" }, ID_ASC],
} as const satisfies Record<string, SortKey[]>;
export type ProblemSort = keyof typeof PROBLEM_SORTS;
/** Friendly aliases accepted on input. */
export const PROBLEM_SORT_ALIASES: Record<string, ProblemSort> = { recent: "created_desc", active: "activity_desc", contributions: "contributions_desc", updated: "updated_desc" };

export interface ProblemFilters {
  discipline?: string;
  collection?: string;
  status?: ProblemStatus;
  tag?: string;
  q?: string;
}

/** Strip LIKE wildcards / backslashes from a user search string for the trigram (ILIKE) half of the search. */
export function likeSafe(q: string): string {
  return q.replace(/[%_*\\]/g, " ").replace(/\s+/g, " ").trim();
}

/** Full-text (websearch_to_tsquery 'english') OR trigram-indexed title ILIKE. */
export function textCondition(q: string, ftsCol = "search_tsv", titleCol = "title"): string {
  const parts = [`${ftsCol}.wfts(english).${lit(q)}`];
  const like = likeSafe(q);
  if (like.length >= 2) parts.push(`${titleCol}.ilike.${lit(`*${like}*`)}`);
  return parts.length === 1 ? parts[0] : `or(${parts.join(",")})`;
}

export async function listProblems(db: DbClient, f: ProblemFilters, sort: ProblemSort, limit: number, cursor: (string | number)[] | null): Promise<Page<ProblemSummaryOut>> {
  const keys = PROBLEM_SORTS[sort] as readonly SortKey[] as SortKey[];
  const q = new Query(PROBLEM_SUMMARY_SELECT).order(keys).limit(limit + 1);
  if (f.discipline) {
    const slugs = descendantSlugs(await listAllDisciplines(db), f.discipline);
    if (slugs.length === 0) return { items: [], next_cursor: null, limit };
    q.where(`or(discipline_slug.in.${inList(slugs)},secondary_discipline_slugs.ov.${arrLit(slugs)})`);
  }
  if (f.collection) q.filter("collection_slugs", "cs", arrLit([f.collection]));
  if (f.status) q.eq("status", f.status);
  if (f.tag) q.filter("tags", "cs", arrLit([f.tag]));
  if (f.q) q.where(textCondition(f.q));
  if (cursor) q.where(keysetCondition(keys, cursor));
  const { rows } = await db.select(PUBLIC_VIEWS.problems, q.toString());
  const page = rows.slice(0, limit);
  return {
    items: page.map(mapProblemSummary),
    next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1], keys) : null,
    limit,
  };
}

const PROBLEM_ID_RE = /^LTSB-\d{4,6}$/;

export interface StatusHistoryEntry {
  from_status: ProblemStatus | null;
  to_status: ProblemStatus;
  decided_by_type: string;
  rule_id: string | null;
  reason: string;
  evidence: unknown[];
  created_at: string;
}

export type ProblemDetail = ProblemOut & {
  disciplines: { slug: string; name: string; is_primary: boolean }[];
  collections: { slug: string; name: string }[];
  related_problems: ProblemSummaryOut[];
  status_history: StatusHistoryEntry[];
  contributions_preview: Contribution[];
  contribution_counts_by_type: Record<string, number>;
};

/** Fetch one public problem by LTSB id or slug, or null (hidden / proposed / unknown -> 404 upstream). */
export async function getProblem(db: DbClient, idOrSlug: string, opts: { includePreview?: boolean } = {}): Promise<ProblemDetail | null> {
  if (/^ltsb-\d{4,6}$/i.test(idOrSlug)) idOrSlug = idOrSlug.toUpperCase();
  let key: "id" | "slug";
  if (PROBLEM_ID_RE.test(idOrSlug)) key = "id";
  else if (idOrSlug.length <= 120 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(idOrSlug)) key = "slug";
  else return null;
  const { rows } = await db.select(PUBLIC_VIEWS.problems, new Query(PROBLEM_DETAIL_SELECT).eq(key, idOrSlug).limit(1).toString());
  if (!rows[0]) return null;
  const p = mapProblem(rows[0]);

  const discSlugs = [p.discipline_slug, ...p.secondary_discipline_slugs];
  const [disc, coll, related, history, contribs] = await Promise.all([
    db.select<{ slug: string; name: string }>(PUBLIC_VIEWS.disciplines, new Query("slug,name").filter("slug", "in", inList(discSlugs)).limit(50).toString()),
    p.collection_slugs.length
      ? db.select<{ slug: string; name: string }>(PUBLIC_VIEWS.collections, new Query("slug,name").filter("slug", "in", inList(p.collection_slugs)).order([{ col: "slug", dir: "asc", kind: "string" }]).limit(50).toString())
      : Promise.resolve({ rows: [] as { slug: string; name: string }[], count: null }),
    p.related_problem_ids.length
      ? db.select(PUBLIC_VIEWS.problems, new Query(PROBLEM_SUMMARY_SELECT).filter("id", "in", inList(p.related_problem_ids.slice(0, 50))).order([ID_ASC]).limit(50).toString())
      : Promise.resolve({ rows: [] as Record<string, unknown>[], count: null }),
    // Status history is not exposed by a view; read only safe columns, and only for a problem already proven public above.
    db.select<Record<string, unknown>>("problem_status_history", new Query("from_status,to_status,decided_by_type,rule_id,reason,evidence,created_at")
      .eq("problem_id", p.id).order([{ col: "created_at", dir: "asc", kind: "string" }, { col: "id", dir: "asc", kind: "number" }]).limit(200).toString()),
    opts.includePreview === false ? Promise.resolve({ rows: [] as Record<string, unknown>[], count: null })
      : db.select(PUBLIC_VIEWS.contributions, new Query(CONTRIBUTION_SELECT).eq("problem_id", p.id)
        .order([{ col: "score", dir: "desc", kind: "number" }, { col: "created_at", dir: "asc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }]).limit(10).toString()),
  ]);
  const byType = await countByType(db, p.id);
  const nameOf = new Map(disc.rows.map((d) => [d.slug, d.name]));
  const preview = contribs.rows.map(mapContribution).sort(compareRanked);
  return {
    ...p,
    disciplines: discSlugs.filter((s) => nameOf.has(s)).map((s) => ({ slug: s, name: nameOf.get(s)!, is_primary: s === p.discipline_slug })),
    collections: coll.rows.map((c) => ({ slug: c.slug, name: c.name })),
    related_problems: related.rows.map(mapProblemSummary),
    status_history: history.rows.map((h) => ({
      from_status: (h.from_status as ProblemStatus | null) ?? null,
      to_status: h.to_status as ProblemStatus,
      decided_by_type: String(h.decided_by_type ?? ""),
      rule_id: typeof h.rule_id === "string" ? h.rule_id : null,
      reason: String(h.reason ?? ""),
      evidence: Array.isArray(h.evidence) ? h.evidence : [],
      created_at: iso(h.created_at),
    })),
    contributions_preview: preview,
    contribution_counts_by_type: byType,
  };
}

async function countByType(db: DbClient, problemId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const { rows } = await db.select<{ type: string }>(PUBLIC_VIEWS.contributions, new Query("type").eq("problem_id", problemId).limit(1000).toString());
  for (const r of rows) out[r.type] = (out[r.type] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
