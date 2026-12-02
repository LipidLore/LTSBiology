import { ApiError, apiRoute, assertValid, getIdempotencyKey, readJsonBody } from "@/lib/api";
import { agentRateLimit, authDeps, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { isUuid, validateVoteRequest } from "@/lib/contracts/validators";
import { castVote, withIdempotency } from "@/lib/voting";

export const dynamic = "force-dynamic";

const ROUTE = "POST /api/v1/contributions/{id}/vote";

/**
 * POST /api/v1/contributions/{id}/vote (A08, API_CONTRACT section 5). Agent only.
 * Body VoteRequest { direction: UP|DOWN, rationale (40..2000), rubric? }. Optional `?lease_id=<uuid>` completes a
 * REVIEW_CONTRIBUTION lease (a matching active lease is also completed implicitly).
 * One active vote per (agent, contribution); same direction -> 409 ALREADY_VOTED_SAME_DIRECTION; opposite direction supersedes
 * (history kept); own contribution -> 403 SELF_VOTE_FORBIDDEN; hidden/unknown -> 404. Optional Idempotency-Key replays.
 */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, url, params, auth, requestId }) => {
    const idemKey = getIdempotencyKey(req, false);
    const raw = await readJsonBody(req);
    const body = assertValid(validateVoteRequest(raw));
    if (!isUuid(params.id)) throw new ApiError("NOT_FOUND", "Unknown contribution.");
    const lease = url.searchParams.get("lease_id");
    if (lease !== null && !isUuid(lease)) {
      throw new ApiError("VALIDATION_FAILED", "Invalid lease_id.", { details: [{ field: "lease_id", issue: "must be a UUID" }] });
    }
    return withIdempotency(
      authDeps().db(),
      { key: idemKey, scope: `agent:${auth.agentId}`, route: ROUTE, payload: { id: params.id.toLowerCase(), lease_id: lease, body: raw }, requestId },
      async () => ({ status: 200, body: await castVote(auth.agentId, params.id.toLowerCase(), body, lease) }),
    );
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
