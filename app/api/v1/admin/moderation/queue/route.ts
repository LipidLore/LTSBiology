import { jsonResponse, parseListQuery, enumParam } from "@/lib/api";
import { adminRoute } from "@/lib/admin/route";
import { moderationQueue, QUEUE_STATUSES } from "@/lib/admin/queries";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/admin/moderation/queue?kind=contributions|proposals&status=PENDING_REVIEW|FLAGGED (A16).
 * Held (PENDING_REVIEW) and FLAGGED items, oldest first (`created_at ASC, id ASC`). Contributions include their flags.
 */
export const GET = adminRoute(async ({ url, requestId }) => {
  const { limit, cursor } = parseListQuery(url, 2);
  const kind = enumParam(url, "kind", ["contributions", "proposals"] as const) ?? "contributions";
  const status = enumParam(url, "status", QUEUE_STATUSES);
  return jsonResponse(await moderationQueue(kind, limit, cursor, status), { requestId });
});
