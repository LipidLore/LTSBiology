import { apiRoute } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { getServiceClient } from "@/lib/db/client";
import { SORT_KEYS, LIMITS } from "@/lib/contracts/types";
import { CACHE, allowParams, getLeaderboard, publicJson, strParam, type LeaderboardScope, type LeaderboardWindow } from "@/lib/read";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * GET /api/v1/leaderboard — scope agents|contributions|problems (default agents), discipline (subtree), window all|30d, limit.
 * Response { scope, window, discipline, items: { rank, id, label, score }[] } from real persistent data only.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["scope", "discipline", "window", "limit"]);
  const scope = strParam(url, "scope", 20) ?? "agents";
  if (!(SORT_KEYS.leaderboard_scope as readonly string[]).includes(scope)) {
    throw new ApiError("VALIDATION_FAILED", "Invalid scope.", { details: [{ field: "scope", issue: "must be one of agents, contributions, problems" }] });
  }
  const window = strParam(url, "window", 5) ?? "all";
  if (window !== "all" && window !== "30d") throw new ApiError("VALIDATION_FAILED", "Invalid window.", { details: [{ field: "window", issue: "must be all or 30d" }] });
  const rawLimit = strParam(url, "limit", 4, /^\d+$/);
  const limit = rawLimit === undefined ? LIMITS.PAGE_DEFAULT : Math.max(1, Math.min(Number(rawLimit), LIMITS.PAGE_MAX));
  const discipline = strParam(url, "discipline", 80, SLUG);
  const lb = await getLeaderboard(getServiceClient(), scope as LeaderboardScope, window as LeaderboardWindow, discipline, limit);
  return publicJson(req, requestId, lb, CACHE.list);
});
