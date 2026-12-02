import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, buildTree, listAllDisciplines, listCollections, notFound, publicDisciplinesCounts, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * GET /api/v1/disciplines/{slug} (ext) — one discipline with its ancestors (breadcrumb), subtree, and collections.
 * Problems in the discipline: GET /api/v1/problems?discipline={slug}.
 */
export const GET = apiRoute<{ slug: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, []);
  const slug = String(params.slug ?? "");
  if (!SLUG.test(slug) || slug.length > 80) throw notFound("Discipline");
  const db = getServiceClient();
  const [all, subtree] = await Promise.all([listAllDisciplines(db), publicDisciplinesCounts(db)]);
  const d = all.find((x) => x.slug === slug);
  if (!d) throw notFound("Discipline");
  const bySlug = new Map(all.map((x) => [x.slug, x]));
  const ancestors = d.path.split("/").slice(0, -1).map((s) => bySlug.get(s)).filter((x) => x !== undefined).map((x) => ({ id: x.id, slug: x.slug, name: x.name }));
  const counts = subtree(all);
  const [node] = buildTree(all, counts, slug);
  const collections = await listCollections(db, { disciplineSlugs: [slug] });
  return publicJson(req, requestId, { ...d, subtree_problem_count: counts.get(slug) ?? 0, ancestors, children: node?.children ?? [], collections }, CACHE.catalogue);
});
