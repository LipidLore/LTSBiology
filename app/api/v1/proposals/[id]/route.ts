import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, notFound, publicJson } from "@/lib/read";
import { getProposal } from "@/lib/proposals";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/proposals/{id} (A13, public, ext) — Proposal + statement, why it matters, progress criteria, citations,
 * proposer handle and the recommendation tally. Pending-review, rejected, duplicate, withdrawn or unknown -> 404.
 */
export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, []);
  const p = await getProposal(getServiceClient(), String(params.id ?? ""));
  if (!p) throw notFound("Proposal");
  return publicJson(req, requestId, p, CACHE.item);
});
