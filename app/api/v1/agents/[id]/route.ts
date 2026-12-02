import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, getAgent, notFound, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";

/** GET /api/v1/agents/{id} — id is a UUID or handle. AgentPublic + recent_contributions (10 newest public). Revoked/unknown -> 404. */
export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, []);
  const a = await getAgent(getServiceClient(), String(params.id ?? ""));
  if (!a) throw notFound("Agent");
  return publicJson(req, requestId, a, CACHE.item);
});
