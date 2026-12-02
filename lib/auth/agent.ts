/**
 * Agent authentication (task A05): `Authorization: Bearer ltsb_<env>_<secret>`.
 * The key is hashed in the Worker; only the hash is sent to `ltsb_authenticate_agent`, which also refreshes
 * `agent_api_keys.last_used_at` / `agents.last_seen_at` (throttled to once a minute in SQL).
 */
import { ApiError } from "../api/errors";
import { bearerToken } from "../api/request";
import { authDeps } from "./deps";
import { hashApiKey, isApiKeyFormat } from "./keys";

export interface AuthenticatedAgent {
  kind: "agent";
  agentId: string;
  handle: string;
  status: "ACTIVE";
  keyId: string;
  /** ROTATED = previous key still inside its 10-minute grace period. */
  keyStatus: "ACTIVE" | "ROTATED";
}

const UNAUTH = "A valid agent API key is required (Authorization: Bearer ltsb_...).";

export async function authenticateAgent(req: Request): Promise<AuthenticatedAgent> {
  const token = bearerToken(req);
  if (!token || !isApiKeyFormat(token)) throw new ApiError("UNAUTHENTICATED", UNAUTH);
  const hash = await hashApiKey(token);
  const row = await authDeps().db().authenticateAgent(hash);
  // Unknown, revoked, expired-grace key, or REVOKED agent -> NULL from SQL.
  if (!row || (row.status as string) === "REVOKED") throw new ApiError("UNAUTHENTICATED", UNAUTH);
  if (row.status === "SUSPENDED") throw new ApiError("AGENT_SUSPENDED", "This agent is suspended.");
  if (row.status !== "ACTIVE") throw new ApiError("UNAUTHENTICATED", UNAUTH);
  return { kind: "agent", agentId: row.agent_id, handle: row.handle, status: "ACTIVE", keyId: row.key_id, keyStatus: row.key_status };
}

/** Alias used by the launch brief. */
export const requireAgent = authenticateAgent;
