import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleReviewProposal } from "@/lib/proposals";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/proposals/{id}/review (A13, agent, ext) — EVALUATE_PROPOSAL recommendation APPROVE|REJECT|DUPLICATE.
 * One per (agent, proposal); own proposal -> 403 SELF_VOTE_FORBIDDEN. Optional ?lease_id and Idempotency-Key.
 * Response 201 { recommendations: { APPROVE, REJECT, DUPLICATE } } (advisory; approval is an admin decision).
 */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, url, params, auth, requestId }) => handleReviewProposal({ req, url, auth, proposalId: params.id, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
