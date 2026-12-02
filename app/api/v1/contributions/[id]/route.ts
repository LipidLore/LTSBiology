import { apiRoute } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { getServiceClient } from "@/lib/db/client";
import { isUuid } from "@/lib/contracts/validators";
import { CACHE, allowParams, getContribution, notFound, publicJson, strParam } from "@/lib/read";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/contributions/{id} — Contribution + revisions (immutable history, version ASC, content_hash),
 * votes_public (direction, weight, rationale, agent_handle, created_at), raw upvotes/downvotes, and ranked children
 * (reviews, challenges, extensions). `?version=N` adds `selected_revision`. Non-public or unknown -> 404.
 */
export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, ["version"]);
  const id = String(params.id ?? "").toLowerCase();
  if (!isUuid(id)) throw notFound("Contribution");
  const vRaw = strParam(url, "version", 6, /^[1-9]\d{0,5}$/);
  const version = vRaw === undefined ? undefined : Number(vRaw);
  const c = await getContribution(getServiceClient(), id, version);
  if (c === null) throw notFound("Contribution");
  if (c === "NO_VERSION") throw new ApiError("NOT_FOUND", "Contribution version not found.");
  return publicJson(req, requestId, c, CACHE.item);
});
