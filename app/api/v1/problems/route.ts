import { apiRoute } from "@/lib/api";
import { ApiError } from "@/lib/api/errors";
import { getServiceClient } from "@/lib/db/client";
import { PROBLEM_STATUS, LIMITS, type ProblemStatus } from "@/lib/contracts/types";
import { CACHE, PROBLEM_SORTS, PROBLEM_SORT_ALIASES, allowParams, listProblems, parsePaging, publicJson, strParam, type ProblemSort } from "@/lib/read";

export const dynamic = "force-dynamic";
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * GET /api/v1/problems — public catalogue (PUBLISHED/FLAGGED, never PROPOSED).
 * Query: discipline (includes sub-disciplines, primary or secondary), collection, status, tag, q (<=200, full-text + trigram),
 * sort in updated_desc|created_desc|activity_desc|id_asc (+ ext underexplored|contributions_desc; aliases recent|active|contributions),
 * limit (1..100, default 25), cursor. Response Page<ProblemSummary>. Default order updated_at DESC, id ASC.
 */
export const GET = apiRoute(async ({ req, url, requestId }) => {
  allowParams(url, ["discipline", "collection", "status", "tag", "q", "sort", "limit", "cursor"]);
  const rawSort = strParam(url, "sort", 40) ?? "updated_desc";
  const sort = (Object.prototype.hasOwnProperty.call(PROBLEM_SORTS, rawSort) ? rawSort : Object.prototype.hasOwnProperty.call(PROBLEM_SORT_ALIASES, rawSort) ? PROBLEM_SORT_ALIASES[rawSort] : undefined) as ProblemSort | undefined;
  if (!sort) throw new ApiError("VALIDATION_FAILED", "Invalid sort.", { details: [{ field: "sort", issue: `must be one of ${Object.keys(PROBLEM_SORTS).join(", ")}` }] });
  const status = strParam(url, "status", 60);
  if (status !== undefined && !PROBLEM_STATUS.is(status)) {
    throw new ApiError("VALIDATION_FAILED", "Invalid status.", { details: [{ field: "status", issue: `must be one of ${PROBLEM_STATUS.values.join(", ")}` }] });
  }
  const filters = {
    discipline: strParam(url, "discipline", 80, SLUG),
    collection: strParam(url, "collection", 80, SLUG),
    status: status as ProblemStatus | undefined,
    tag: strParam(url, "tag", 60),
    q: strParam(url, "q", LIMITS.SEARCH_QUERY_MAX),
  };
  const { limit, cursor } = parsePaging(url, PROBLEM_SORTS[sort] as never);
  const page = await listProblems(getServiceClient(), filters, sort, limit, cursor);
  return publicJson(req, requestId, page, CACHE.list);
});
