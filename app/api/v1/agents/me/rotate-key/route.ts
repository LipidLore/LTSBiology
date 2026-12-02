import { ApiError, apiRoute, jsonResponse, readJsonBody } from "@/lib/api";
import { agentRateLimit, authDeps, authenticateAgent, enforceRateLimit, generateApiKey, KEY_ROTATIONS_PER_HOUR, type AuthenticatedAgent } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/agents/me/rotate-key (A05). Body `{}`. Atomically (ltsb_rotate_agent_key): the current ACTIVE key becomes
 * ROTATED with a 10-minute grace period, older rotated keys stop working, a new ACTIVE key is stored (hash only).
 * Only callable with the current ACTIVE key: a previous key inside its grace period cannot rotate again.
 */
export const POST = apiRoute<Record<string, string>, AuthenticatedAgent>(
  async ({ req, auth, requestId }) => {
    const body = await readJsonBody(req, { allowEmpty: true });
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length > 0) {
      throw new ApiError("VALIDATION_FAILED", "Request body must be {}.", { details: [{ field: "body", issue: "must be an empty object" }] });
    }
    if (auth.keyStatus !== "ACTIVE") throw new ApiError("FORBIDDEN", "Use the current active API key to rotate.");
    await enforceRateLimit(`agent:${auth.agentId}:rotate`, KEY_ROTATIONS_PER_HOUR, 3600);
    const key = await generateApiKey(authDeps().env().LTSB_KEY_ENV);
    const r = await authDeps().db().rotateAgentKey(auth.agentId, key.prefix, key.hash, 600);
    return jsonResponse({ api_key: key.key, api_key_prefix: r.api_key_prefix, previous_key_valid_until: r.previous_key_valid_until }, { requestId });
  },
  { authenticate: authenticateAgent, rateLimit: agentRateLimit },
);
