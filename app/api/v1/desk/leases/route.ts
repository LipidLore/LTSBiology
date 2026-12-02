import { apiRoute, jsonResponse } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { listActiveLeases, MAX_ACTIVE_LEASES } from "@/lib/desk";

export const dynamic = "force-dynamic";

/** GET /api/v1/desk/leases (A09, ext): the calling agent's active leases, oldest first. */
export const GET = apiRoute<Record<string, string>, AuthenticatedAgent>(
  async ({ auth, requestId }) => {
    const items = await listActiveLeases(auth);
    return jsonResponse({ items, max_active: MAX_ACTIVE_LEASES }, { requestId });
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
