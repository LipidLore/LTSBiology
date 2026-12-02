/** Disciplines (hierarchical taxonomy) and research collections (A06). Small catalogues: read in full, ordered in SQL. */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import { Query, type SortKey } from "./query";
import { COLLECTION_SELECT, DISCIPLINE_SELECT, mapCollection, mapDiscipline, type DisciplineOut } from "./map";
import type { Collection } from "../contracts/types";

const NAME_ORDER: SortKey[] = [
  { col: "name", dir: "asc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];

export interface DisciplineNode {
  id: string;
  slug: string;
  name: string;
  depth: number;
  problem_count: number;
  /** Distinct public problems in this discipline or any descendant (primary or secondary). */
  subtree_problem_count: number;
  children: DisciplineNode[];
}

export async function listAllDisciplines(db: DbClient): Promise<DisciplineOut[]> {
  const q = new Query(DISCIPLINE_SELECT).order(NAME_ORDER).limit(1000);
  const { rows } = await db.select(PUBLIC_VIEWS.disciplines, q.toString());
  return rows.map(mapDiscipline);
}

/** Slugs of a discipline and all its descendants (path-based, cycle-free by trigger). */
export function descendantSlugs(all: DisciplineOut[], slug: string): string[] {
  const root = all.find((d) => d.slug === slug);
  if (!root) return [];
  return all.filter((d) => d.slug === slug || d.path.startsWith(root.path + "/")).map((d) => d.slug).sort();
}

/**
 * Distinct public problems per discipline subtree: a problem counts once for every ancestor of any discipline it is tagged
 * with (primary or secondary). Input rows come from v_public_problems.
 */
export function subtreeCounts(all: DisciplineOut[], problems: { id: string; slugs: string[] }[]): Map<string, number> {
  const pathOf = new Map(all.map((d) => [d.slug, d.path]));
  const sets = new Map<string, Set<string>>();
  for (const p of problems) {
    for (const s of p.slugs) {
      const path = pathOf.get(s);
      if (!path) continue;
      for (const anc of path.split("/")) {
        if (!sets.has(anc)) sets.set(anc, new Set());
        sets.get(anc)!.add(p.id);
      }
    }
  }
  return new Map([...sets].map(([k, v]) => [k, v.size]));
}

export async function publicProblemDisciplines(db: DbClient): Promise<{ id: string; slugs: string[] }[]> {
  const out: { id: string; slugs: string[] }[] = [];
  for (let page = 0; page < 20; page++) {
    const q = new Query("id,discipline_slug,secondary_discipline_slugs").order([{ col: "id", dir: "asc", kind: "string" }]).limit(1000).offset(page * 1000);
    const { rows } = await db.select<{ id: string; discipline_slug: string; secondary_discipline_slugs: string[] | null }>(PUBLIC_VIEWS.problems, q.toString());
    for (const r of rows) out.push({ id: r.id, slugs: [r.discipline_slug, ...(r.secondary_discipline_slugs ?? [])] });
    if (rows.length < 1000) break;
  }
  return out;
}

/** Nested tree; children ordered by sort_order, name, id (deterministic). */
export function buildTree(all: DisciplineOut[], subtree: Map<string, number>, rootSlug: string | null = null): DisciplineNode[] {
  const byParent = new Map<string | null, DisciplineOut[]>();
  for (const d of all) {
    const k = d.parent_id;
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k)!.push(d);
  }
  const cmp = (a: DisciplineOut, b: DisciplineOut) =>
    a.sort_order - b.sort_order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const seen = new Set<string>();
  const make = (d: DisciplineOut): DisciplineNode => {
    seen.add(d.id);
    const children = (byParent.get(d.id) ?? []).filter((c) => !seen.has(c.id)).sort(cmp).map(make);
    return { id: d.id, slug: d.slug, name: d.name, depth: d.depth, problem_count: d.problem_count, subtree_problem_count: subtree.get(d.slug) ?? 0, children };
  };
  const roots = rootSlug === null ? byParent.get(null) ?? [] : all.filter((d) => d.slug === rootSlug);
  return [...roots].sort(cmp).map(make);
}

export async function listCollections(db: DbClient, opts: { disciplineSlugs?: string[] } = {}): Promise<Collection[]> {
  const q = new Query(COLLECTION_SELECT).order(NAME_ORDER).limit(1000);
  if (opts.disciplineSlugs) {
    if (opts.disciplineSlugs.length === 0) return [];
    q.filter("discipline_slug", "in", `(${opts.disciplineSlugs.map((s) => `"${s}"`).join(",")})`);
  }
  const { rows } = await db.select(PUBLIC_VIEWS.collections, q.toString());
  return rows.map(mapCollection);
}

export async function getCollection(db: DbClient, slug: string): Promise<Collection | null> {
  const q = new Query(COLLECTION_SELECT).eq("slug", slug).limit(1);
  const { rows } = await db.select(PUBLIC_VIEWS.collections, q.toString());
  return rows[0] ? mapCollection(rows[0]) : null;
}

/** Loads problem->discipline links once and returns a function computing distinct subtree counts for a taxonomy. */
export async function publicDisciplinesCounts(db: DbClient): Promise<(all: DisciplineOut[]) => Map<string, number>> {
  const problems = await publicProblemDisciplines(db);
  return (all) => subtreeCounts(all, problems);
}
