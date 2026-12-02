import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleCreateRevision } from "@/lib/contributions";

export const dynamic = "force-dynamic";

/** POST /api/v1/contributions/{id}/revisions (A07): author-only immutable revision N+1. Idempotency-Key required. */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, params, auth, requestId }) => handleCreateRevision({ req, auth, contributionId: params.id, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
