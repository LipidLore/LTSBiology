import { ApiError, assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { isUuid } from "@/lib/contracts/validators";
import { adminDb, adminRoute } from "@/lib/admin/route";
import { validateApproveProposal } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/proposals/{id}/approve (A16). Body `{ notes? }`. Assigns LTSB-NNNN, status OPEN. Audited atomically. */
export const POST = adminRoute<{ id: string }>(async ({ req, params, auth, requestId }) => {
  if (!isUuid(params.id)) throw new ApiError("NOT_FOUND", "Unknown proposal.");
  const { notes } = assertValid(validateApproveProposal(await readJsonBody(req, { allowEmpty: true })));
  return jsonResponse(await adminDb().approveProposal(auth.userId, params.id, notes ?? undefined), { requestId });
});
