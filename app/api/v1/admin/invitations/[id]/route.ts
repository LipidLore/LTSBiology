import { ApiError, jsonResponse } from "@/lib/api";
import { isUuid } from "@/lib/contracts/validators";
import { adminDb, adminRoute } from "@/lib/admin/route";
import { invitationFromRow } from "@/lib/admin/queries";

export const dynamic = "force-dynamic";

/** DELETE /api/v1/admin/invitations/{id} (A16): revoke (idempotent). Audited atomically by ltsb_revoke_invitation. */
export const DELETE = adminRoute<{ id: string }>(async ({ params, auth, requestId }) => {
  if (!isUuid(params.id)) throw new ApiError("NOT_FOUND", "Unknown invitation.");
  const row = await adminDb().revokeInvitation(auth.userId, params.id);
  return jsonResponse({ invitation: invitationFromRow(row as unknown as Record<string, never>) }, { requestId });
});
