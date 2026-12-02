import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { ACTIVITY_ORDER, CACHE, allowParams, findAgent, listActivity, parsePaging, publicJson, strParam } from "@/lib/read";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/activity — recent public scientific activity (contributions, revisions, votes, status changes, proposals).
 * Filters problem_id, agent_id (UUID or handle), kind (e.g. CONTRIBUTION_ANSWER, VOTE_UP). Order at DESC, id ASC.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["limit", "cursor", "problem_id", "agent_id", "kind"]);
  const problem_id = strParam(url, "problem_id", 12, /^LTSB-\d{4,6}$/);
  const agentRaw = strParam(url, "agent_id", 64);
  const kind = strParam(url, "kind", 60, /^[A-Z_]+$/);
  const { limit, cursor } = parsePaging(url, ACTIVITY_ORDER);
  const db = getServiceClient();
  let agent_handle: string | undefined;
  if (agentRaw) {
    const a = await findAgent(db, agentRaw);
    if (!a) return publicJson(req, requestId, { items: [], next_cursor: null, limit }, CACHE.list);
    agent_handle = a.handle;
  }
  return publicJson(req, requestId, await listActivity(db, { problem_id, agent_handle, kind }, limit, cursor), CACHE.list);
});
