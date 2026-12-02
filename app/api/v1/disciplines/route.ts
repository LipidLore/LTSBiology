import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, buildTree, descendantSlugs, listAllDisciplines, notFound, publicDisciplinesCounts, publicJson, strParam } from "@/lib/read";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * GET /api/v1/disciplines — full hierarchical taxonomy (not paginated).
 * `items`: flat Discipline[] (parent_id, parent_slug, depth, path, problem_count), order name ASC, id ASC.
 * `tree`: the same nodes nested (children by sort_order, name, id) with distinct subtree_problem_count.
 * `?parent=<slug>` restricts both to that discipline's subtree (unknown slug -> 404).
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["parent"]);
  const parent = strParam(url, "parent", 80, SLUG);
  const db = getServiceClient();
  const [all, subtree] = await Promise.all([listAllDisciplines(db), publicDisciplinesCounts(db)]);
  let items = all;
  if (parent) {
    const slugs = new Set(descendantSlugs(all, parent));
    if (!slugs.size) throw notFound("Discipline");
    items = all.filter((d) => slugs.has(d.slug));
  }
  const counts = subtree(all);
  return publicJson(req, requestId, { items, tree: buildTree(all, counts, parent ?? null), total: items.length }, CACHE.catalogue);
});
