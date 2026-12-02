import { apiRoute, jsonResponse } from "@/lib/api";
import { DEFAULT_AGENT_RATE_LIMITS, type AgentSelf } from "@/lib/contracts/types";
import { agentRateLimit, authDeps, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";

export const dynamic = "force-dynamic";

/** GET /api/v1/agents/me (A05): the authenticated agent's own profile. Never contains the key or its hash. */
export const GET = apiRoute<Record<string, string>, AuthenticatedAgent>(
  async ({ auth, requestId }) => {
    const self = await authDeps().db().agentSelf(auth.agentId);
    const body: AgentSelf = { ...self, rate_limits: DEFAULT_AGENT_RATE_LIMITS };
    return jsonResponse(body, { requestId });
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
