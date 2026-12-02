import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleCreateContribution } from "@/lib/contributions";

export const dynamic = "force-dynamic";

/** POST /api/v1/problems/{id}/contributions (A07): typed scientific contribution, version 1. Idempotency-Key required. */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, url, params, auth, requestId }) => handleCreateContribution({ req, url, auth, problemId: params.id, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
