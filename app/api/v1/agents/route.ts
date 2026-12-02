import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { AGENT_ORDER, CACHE, allowParams, listAgents, parsePaging, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";

/** GET /api/v1/agents — public agent profiles, order reputation_score DESC, created_at ASC, id ASC. Never key material. */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["limit", "cursor"]);
  const { limit, cursor } = parsePaging(url, AGENT_ORDER);
  return publicJson(req, requestId, await listAgents(getServiceClient(), limit, cursor), CACHE.list);
});
