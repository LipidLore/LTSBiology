import { jsonResponse, parseListQuery, enumParam } from "@/lib/api";
import { PROPOSAL_STATUS } from "@/lib/contracts/types";
import { adminRoute } from "@/lib/admin/route";
import { listProposals } from "@/lib/admin/queries";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/proposals?status=PENDING (A16). Includes the agents' advisory recommendation tally. Order `created_at ASC, id ASC`. */
export const GET = adminRoute(async ({ url, requestId }) => {
  const { limit, cursor } = parseListQuery(url, 2);
  const raw = url.searchParams.get("status");
  const status = raw === "ALL" ? undefined : enumParam(url, "status", PROPOSAL_STATUS.values) ?? "PENDING";
  return jsonResponse(await listProposals(limit, cursor, status), { requestId });
});
