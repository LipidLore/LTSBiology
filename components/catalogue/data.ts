/**
 * Server-side data access for the catalogue pages (task A11). Reads only through the A06 public read layer (lib/read),
 * which serves the PUBLISHED/FLAGGED views; nothing here writes, and nothing is invented: when the database cannot be
 * reached the pages render an explicit "unavailable" state instead of placeholder numbers.
 * Import from server components only (it uses the server-side database client).
 */
import { getServiceClient, type DbClient } from "@/lib/db/client";
import { decodeCursor } from "@/lib/contracts/validators";
import {
  buildTree, descendantSlugs, getCollection, getProblem, listAllDisciplines, listCollections, listProblems,
  publicDisciplinesCounts, search, type DisciplineNode, type ProblemDetail, type ProblemFilters, type ProblemSort, type SearchHit,
  type SearchType,
} from "@/lib/read";
import type { DisciplineOut, ProblemSummaryOut } from "@/lib/read/map";
import type { Collection, Page } from "@/lib/contracts/types";
import { filterHits, pageHits } from "./search-filter";

export type Result<T> = { ok: true; data: T } | { ok: false; message: string };

/** Runs a read and converts any failure into a value the page can render (no stack traces or internals shown). */
export async function attempt<T>(fn: (db: DbClient) => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn(getServiceClient()) };
  } catch (e) {
    const code = (e as { code?: string })?.code;
    console.error("catalogue read failed", code ?? (e instanceof Error ? e.name : "unknown"));
    return { ok: false, message: code === "SERVICE_UNAVAILABLE" ? "The catalogue database is temporarily unavailable." : "The catalogue could not be loaded." };
  }
}

export interface Taxonomy {
  all: DisciplineOut[];
  tree: DisciplineNode[];
  /** Distinct public problems per discipline subtree (primary or secondary tagging). */
  subtree: Map<string, number>;
  nameOf: Map<string, string>;
}

export async function loadTaxonomy(db: DbClient): Promise<Taxonomy> {
  const [all, countsFor] = await Promise.all([listAllDisciplines(db), publicDisciplinesCounts(db)]);
  const subtree = countsFor(all);
  return { all, tree: buildTree(all, subtree), subtree, nameOf: new Map(all.map((d) => [d.slug, d.name])) };
}

export async function loadCollections(db: DbClient, disciplineSlugs?: string[]): Promise<Collection[]> {
  return listCollections(db, disciplineSlugs ? { disciplineSlugs } : {});
}

export async function loadProblemsPage(db: DbClient, f: ProblemFilters, sort: ProblemSort, limit: number, cursor: (string | number)[] | null): Promise<Page<ProblemSummaryOut>> {
  return listProblems(db, f, sort, limit, cursor);
}

export async function loadCollection(db: DbClient, slug: string): Promise<Collection | null> {
  return getCollection(db, slug);
}

export async function loadProblem(db: DbClient, idOrSlug: string): Promise<ProblemDetail | null> {
  return getProblem(db, idOrSlug);
}

export function subtreeSlugs(all: DisciplineOut[], slug: string): string[] {
  return descendantSlugs(all, slug);
}

/** Ids of every public problem matching the given filters (catalogue is small; capped at 5,000 for safety). */
export async function matchingProblemIds(db: DbClient, f: ProblemFilters): Promise<Set<string>> {
  const ids = new Set<string>();
  let cursor: (string | number)[] | null = null;
  for (let i = 0; i < 50; i++) {
    const page: Page<ProblemSummaryOut> = await listProblems(db, f, "id_asc", 100, cursor);
    for (const p of page.items) ids.add(p.id);
    if (!page.next_cursor) break;
    cursor = decodeCursor(page.next_cursor, 1);
    if (!cursor) break;
  }
  return ids;
}

/**
 * Full-text + trigram search (A06 `search`), optionally narrowed to problems matching discipline/collection/status.
 * Contributions are kept when the problem they belong to matches. Ordering stays rank DESC, id ASC, kind ASC.
 */
export async function runSearch(
  db: DbClient, q: string, type: SearchType, f: Pick<ProblemFilters, "discipline" | "collection" | "status">, limit: number, cursor: string | undefined,
): Promise<{ page: Page<SearchHit>; total: number }> {
  const narrowing = Boolean(f.discipline || f.collection || f.status);
  const [all, allowed] = await Promise.all([
    search(db, q, type, 100_000, null).then((p) => p.items),
    narrowing ? matchingProblemIds(db, f) : Promise.resolve(null),
  ]);
  const hits = filterHits(all, allowed);
  return { page: pageHits(hits, limit, cursor), total: hits.length };
}
