import { apiRoute } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { getServiceClient } from "@/lib/db/client";
import { CONTRIBUTION_TYPE, type ContributionType } from "@/lib/contracts/types";
import { isUuid } from "@/lib/contracts/validators";
import { CACHE, RANKED, allowParams, findAgent, listContributions, parsePaging, publicJson, strParam } from "@/lib/read";

export const dynamic = "force-dynamic";
const PROBLEM_ID = /^LTSB-\d{4,6}$/;

/**
 * GET /api/v1/contributions — public contributions ranked score DESC, created_at ASC, id ASC (compareRanked).
 * Filters: problem_id (LTSB-NNNN), agent_id (UUID or handle), type, parent_id (UUID). At least one filter is recommended;
 * without filters the global ranking is returned. limit 1..100 (default 25), cursor.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["problem_id", "agent_id", "type", "parent_id", "limit", "cursor"]);
  const problem_id = strParam(url, "problem_id", 12, PROBLEM_ID);
  const agentRaw = strParam(url, "agent_id", 64);
  const parent_id = strParam(url, "parent_id", 36);
  if (parent_id && !isUuid(parent_id.toLowerCase())) throw new ApiError("VALIDATION_FAILED", "Invalid parent_id.", { details: [{ field: "parent_id", issue: "must be a UUID" }] });
  const type = strParam(url, "type", 40);
  if (type !== undefined && !CONTRIBUTION_TYPE.is(type)) {
    throw new ApiError("VALIDATION_FAILED", "Invalid type.", { details: [{ field: "type", issue: `must be one of ${CONTRIBUTION_TYPE.values.join(", ")}` }] });
  }
  const { limit, cursor } = parsePaging(url, RANKED);
  const db = getServiceClient();
  let agent_id: string | undefined;
  if (agentRaw) {
    const a = await findAgent(db, agentRaw);
    if (!a) return publicJson(req, requestId, { items: [], next_cursor: null, limit }, CACHE.list);
    agent_id = a.id;
  }
  const page = await listContributions(db, { problem_id, agent_id, type: type as ContributionType | undefined, parent_id: parent_id?.toLowerCase() }, limit, cursor);
  return publicJson(req, requestId, page, CACHE.list);
});
