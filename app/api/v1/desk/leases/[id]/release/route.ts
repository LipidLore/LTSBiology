import { apiRoute, assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { assertLeaseId, releaseLease, validateReleaseRequest } from "@/lib/desk";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/desk/leases/{id}/release (A09): body { "outcome": "COMPLETED"|"ABANDONED" } (default ABANDONED).
 * Returns the Lease with status COMPLETED or RELEASED; releasing an already-ended lease returns it unchanged.
 */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, auth, params, requestId }) => {
    const id = assertLeaseId(params.id);
    const { outcome } = assertValid(validateReleaseRequest(await readJsonBody(req, { allowEmpty: true })));
    return jsonResponse(await releaseLease(auth, id, outcome), { requestId });
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
