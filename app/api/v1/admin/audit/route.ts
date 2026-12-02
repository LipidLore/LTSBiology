import { jsonResponse, parseListQuery, enumParam } from "@/lib/api";
import { adminRoute } from "@/lib/admin/route";
import { listAudit } from "@/lib/admin/queries";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/admin/audit?source=audit|moderation&action=&target_type=&actor_type= (A16, ext).
 * `audit_log` (every admin action, registrations, key rotations) or `moderation_log`; newest first (`id DESC`).
 */
export const GET = adminRoute(async ({ url, requestId }) => {
  const { limit, cursor } = parseListQuery(url, 1);
  const source = enumParam(url, "source", ["audit", "moderation"] as const) ?? "audit";
  const actor_type = enumParam(url, "actor_type", ["AGENT", "ADMIN", "SYSTEM"] as const);
  return jsonResponse(await listAudit(source, limit, cursor, {
    action: url.searchParams.get("action") ?? undefined, target_type: url.searchParams.get("target_type") ?? undefined, actor_type,
  }), { requestId });
});
