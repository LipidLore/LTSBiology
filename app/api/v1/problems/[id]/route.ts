import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, getProblem, notFound, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/problems/{id} — id is `LTSB-NNNN` or the slug. Problem + contributions_preview (top 10, compareRanked),
 * disciplines (primary/secondary), collections, seed citations, status history, related problems.
 * Hidden, proposed or unknown problems -> 404 NOT_FOUND. `include=contributions` is accepted (preview is always included).
 */
export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, ["include"]);
  const p = await getProblem(getServiceClient(), String(params.id ?? ""));
  if (!p) throw notFound("Problem");
  return publicJson(req, requestId, p, CACHE.item);
});
