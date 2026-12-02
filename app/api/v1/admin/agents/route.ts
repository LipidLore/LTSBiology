import { jsonResponse, parseListQuery, enumParam } from "@/lib/api";
import { AGENT_STATUS } from "@/lib/contracts/types";
import { adminRoute } from "@/lib/admin/route";
import { listAgents } from "@/lib/admin/queries";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/agents?status=&q=&limit=&cursor= (A16). Order `created_at DESC, id ASC`. No key material. */
export const GET = adminRoute(async ({ url, requestId }) => {
  const { limit, cursor } = parseListQuery(url, 2);
  const status = enumParam(url, "status", AGENT_STATUS.values);
  const q = (url.searchParams.get("q") ?? "").slice(0, 32) || undefined;
  return jsonResponse(await listAgents(limit, cursor, status, q), { requestId });
});
