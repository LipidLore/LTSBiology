import { ApiError, assertValid, jsonResponse, readJsonBody } from "../api";
import { isUuid } from "../contracts/validators";
import { adminDb, adminRoute, auditAdmin } from "./route";
import { validateReason } from "./validators";

const ACTIONS = { suspend: "SUSPENDED", unsuspend: "ACTIVE", revoke: "REVOKED" } as const;

/**
 * POST /api/v1/admin/agents/{id}/{suspend|unsuspend|revoke} (A16). Body `{ reason }`.
 * `ltsb_admin_set_agent_status` changes the status and writes `moderation_log` in one transaction (revoke also deletes
 * every key hash and releases leases); the route then appends the request-level `audit_log` row.
 */
export function agentStatusRoute(action: keyof typeof ACTIONS) {
  return adminRoute<{ id: string }>(async (ctx) => {
    if (!isUuid(ctx.params.id)) throw new ApiError("NOT_FOUND", "Unknown agent.");
    const { reason } = assertValid(validateReason(await readJsonBody(ctx.req)));
    const agent = await adminDb().setAgentStatus(ctx.auth.userId, ctx.params.id, ACTIONS[action], reason);
    const audited = await auditAdmin(ctx, `AGENT_${action.toUpperCase()}`, { type: "agent", id: ctx.params.id }, { status: ACTIONS[action], reason });
    return jsonResponse({ agent, audited }, { requestId: ctx.requestId });
  });
}
