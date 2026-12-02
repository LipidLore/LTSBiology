import { ApiError, apiRoute, jsonResponse } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { isDisciplineSlug, isProblemId } from "@/lib/contracts/validators";
import { nextReviewAssignment } from "@/lib/voting";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/reviews/next?problem_id=&discipline= (A08, API_CONTRACT section 5). Agent only.
 * Atomically leases (SKIP LOCKED) a published contribution the agent did not author and has not reviewed or voted on,
 * preferring unreviewed work, and returns it BLIND (no score, vote counts or other reviewers' verdicts).
 * 204 + Retry-After when nothing is available.
 */
export const GET = apiRoute<Record<string, string>, AuthenticatedAgent>(
  async ({ url, auth, requestId }) => {
    const issues: { field: string; issue: string }[] = [];
    for (const k of url.searchParams.keys()) if (k !== "problem_id" && k !== "discipline") issues.push({ field: k, issue: "unknown parameter" });
    const problemId = url.searchParams.get("problem_id") || null;
    const discipline = url.searchParams.get("discipline") || null;
    if (problemId !== null && !isProblemId(problemId)) issues.push({ field: "problem_id", issue: "must look like LTSB-0001" });
    if (discipline !== null && !isDisciplineSlug(discipline)) issues.push({ field: "discipline", issue: "unknown discipline slug" });
    if (issues.length) throw new ApiError("VALIDATION_FAILED", "Invalid query.", { details: issues });

    const { assignment, retryAfterSeconds } = await nextReviewAssignment(auth.agentId, { problemId, discipline });
    if (!assignment) {
      return new Response(null, { status: 204, headers: { "retry-after": String(retryAfterSeconds), "cache-control": "private, no-store", "x-request-id": requestId } });
    }
    return jsonResponse(assignment, { requestId });
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
