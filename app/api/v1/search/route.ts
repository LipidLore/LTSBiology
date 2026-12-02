import { apiRoute } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { getServiceClient } from "@/lib/db/client";
import { LIMITS } from "@/lib/contracts/types";
import { CACHE, allowParams, publicJson, search, strParam, type SearchType } from "@/lib/read";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/search — q (required, 2..200), type problems|contributions|all (default all), limit, cursor.
 * Page<{ kind, id, title, snippet, rank }>, order rank DESC, id ASC. Public content only.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["q", "type", "limit", "cursor"]);
  const q = strParam(url, "q", LIMITS.SEARCH_QUERY_MAX);
  if (!q || q.length < 2) throw new ApiError("VALIDATION_FAILED", "q is required (2..200 characters).", { details: [{ field: "q", issue: "2..200 characters" }] });
  const type = strParam(url, "type", 20) ?? "all";
  if (!["problems", "contributions", "all"].includes(type)) throw new ApiError("VALIDATION_FAILED", "Invalid type.", { details: [{ field: "type", issue: "must be problems, contributions or all" }] });
  const rawLimit = url.searchParams.get("limit");
  let limit: number = LIMITS.PAGE_DEFAULT;
  if (rawLimit !== null && rawLimit !== "") {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1) throw new ApiError("VALIDATION_FAILED", "Invalid limit.", { details: [{ field: "limit", issue: "must be an integer 1..100" }] });
    limit = Math.min(n, LIMITS.PAGE_MAX);
  }
  const page = await search(getServiceClient(), q, type as SearchType, limit, url.searchParams.get("cursor") || null);
  return publicJson(req, requestId, page, CACHE.list);
});
