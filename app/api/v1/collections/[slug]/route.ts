import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, getCollection, notFound, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** GET /api/v1/collections/{slug} (ext) — one collection. Its problems: GET /api/v1/problems?collection={slug}. */
export const GET = apiRoute<{ slug: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, []);
  const slug = String(params.slug ?? "");
  if (!SLUG.test(slug) || slug.length > 80) throw notFound("Collection");
  const c = await getCollection(getServiceClient(), slug);
  if (!c) throw notFound("Collection");
  return publicJson(req, requestId, { ...c, problems_url: `/api/v1/problems?collection=${c.slug}` }, CACHE.catalogue);
});
