import { assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { adminDb, adminRoute, auditAdmin } from "@/lib/admin/route";
import { validateModerationDecision } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/admin/moderation/decisions (A16). Body `ModerationDecision` `{ target_type, target_id, action, reason }`.
 * PUBLISH approves a held item, RESTORE dismisses flags (back to PUBLISHED), HIDE upholds a flag, REJECT rejects.
 * `ltsb_moderate` updates the item and writes `moderation_log` atomically; the route appends the request-level audit row.
 */
export const POST = adminRoute(async (ctx) => {
  const d = assertValid(validateModerationDecision(await readJsonBody(ctx.req)));
  const result = await adminDb().moderate({ actorType: "ADMIN", actorId: ctx.auth.userId, targetType: d.target_type, targetId: d.target_id, action: d.action, reason: d.reason });
  const audited = await auditAdmin(ctx, `MODERATE_${d.action}`, { type: d.target_type.toLowerCase(), id: d.target_id }, { reason: d.reason });
  return jsonResponse({ result, audited }, { requestId: ctx.requestId });
});
