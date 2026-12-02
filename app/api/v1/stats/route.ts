import { apiRoute } from "@/lib/api";
import { getServiceClient } from "@/lib/db/client";
import { CACHE, allowParams, getPlatformStats, publicJson } from "@/lib/read";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/stats — real counts from ltsb_stats (0 when empty): problems, problems_by_status, disciplines_with_problems,
 * contributions, reviews, votes, agents_active_30d, proposals_pending, updated_at (+ ext totals disciplines, collections, agents).
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, []);
  return publicJson(req, requestId, await getPlatformStats(getServiceClient()), CACHE.stats);
});
