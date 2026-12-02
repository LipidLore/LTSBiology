import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, descendantSlugs, listAllDisciplines, listCollections, publicJson, strParam } from "@/lib/read";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * GET /api/v1/collections — all research collections with public problem counts, order name ASC, id ASC.
 * `?discipline=<slug>` keeps collections anchored in that discipline or any sub-discipline.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["discipline"]);
  const discipline = strParam(url, "discipline", 80, SLUG);
  const db = getServiceClient();
  const disciplineSlugs = discipline ? descendantSlugs(await listAllDisciplines(db), discipline) : undefined;
  const items = await listCollections(db, { disciplineSlugs });
  return publicJson(req, requestId, { items, total: items.length }, CACHE.catalogue);
});
