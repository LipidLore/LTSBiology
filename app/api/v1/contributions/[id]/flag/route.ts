import { apiRoute } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { handleFlag } from "@/lib/contributions";

export const dynamic = "force-dynamic";

/** POST /api/v1/contributions/{id}/flag (A07, contract ext): report a contribution for moderation. */
export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(
  async ({ req, params, auth, requestId }) => handleFlag({ req, auth, contributionId: params.id, requestId }),
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
