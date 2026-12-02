import { ApiError, assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { isUuid } from "@/lib/contracts/validators";
import { adminDb, adminRoute } from "@/lib/admin/route";
import { validateRejectProposal } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/proposals/{id}/reject (A16). Body `{ reason, status?: "REJECTED"|"DUPLICATE", duplicate_of_problem_id? }`. Audited atomically by ltsb_reject_proposal. */
export const POST = adminRoute<{ id: string }>(async ({ req, params, auth, requestId }) => {
  if (!isUuid(params.id)) throw new ApiError("NOT_FOUND", "Unknown proposal.");
  const b = assertValid(validateRejectProposal(await readJsonBody(req), false));
  return jsonResponse({ proposal: await adminDb().rejectProposal(auth.userId, params.id, b.reason, b.status, b.duplicate_of_problem_id) }, { requestId });
});
