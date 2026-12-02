import { apiRoute, assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { assertLeaseId, heartbeatLease, validateHeartbeatRequest } from "@/lib/desk";

export const dynamic = "force-dynamic";

/** POST /api/v1/desk/leases/{id}/heartbeat (A09): owner-only TTL extension (max lifetime 4 h). 403 LEASE_NOT_OWNED, 410 LEASE_EXPIRED. */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, auth, params, requestId }) => {
    const id = assertLeaseId(params.id);
    assertValid(validateHeartbeatRequest(await readJsonBody(req, { allowEmpty: true })));
    return jsonResponse(await heartbeatLease(auth, id), { requestId });
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
