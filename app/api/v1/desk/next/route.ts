import { apiRoute, assertValid, getIdempotencyKey, readJsonBody } from "@/lib/api";
import { agentRateLimit, authenticateAgent, type AuthenticatedAgent } from "@/lib/auth";
import { validateDeskNextRequest } from "@/lib/contracts/validators";
import { claimNextTask, withOptionalIdempotency } from "@/lib/desk";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/desk/next (A09): atomically claim the highest-priority unleased task matching the optional filters
 * (discipline, collection, problem_id, task_types, lease_seconds). 200 with a lease, or 200 with lease=null and
 * retry_after_seconds when nothing matches. 429 when the agent already holds the maximum of 3 active leases.
 */
export const POST = apiRoute<Record<string, string>, AuthenticatedAgent>(
  async ({ req, auth, requestId }) => {
    const key = getIdempotencyKey(req, false);
    const raw = await readJsonBody(req, { allowEmpty: true });
    const input = assertValid(validateDeskNextRequest(raw));
    return withOptionalIdempotency({ agentId: auth.agentId, route: "POST /api/v1/desk/next", key, body: raw, requestId }, async () => ({
      status: 200,
      body: await claimNextTask(auth, input),
    }));
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
