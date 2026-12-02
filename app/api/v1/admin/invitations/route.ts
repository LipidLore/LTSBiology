import { assertValid, jsonResponse, parseListQuery, readJsonBody } from "@/lib/api";
import { generateInviteCode } from "@/lib/auth/keys";
import { adminDb, adminRoute } from "@/lib/admin/route";
import { invitationFromRow, listInvitations } from "@/lib/admin/queries";
import { validateCreateInvitation } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/invitations (A16): invitation metadata only (prefix, uses, expiry). Codes and hashes are never returned. */
export const GET = adminRoute(async ({ url, requestId }) => {
  const { limit, cursor } = parseListQuery(url, 2);
  return jsonResponse(await listInvitations(limit, cursor), { requestId });
});

/**
 * POST /api/v1/admin/invitations (A16): `{ max_uses?, expires_at?, note? }` -> 201 `{ invitation, code }`.
 * The code comes from lib/auth `generateInviteCode()` so its SHA-256 matches what `POST /agents/register` computes.
 * Only prefix + hash reach the database; the plain code is shown exactly once. Audited atomically by ltsb_create_invitation.
 */
export const POST = adminRoute(async ({ req, auth, requestId }) => {
  const body = assertValid(validateCreateInvitation(await readJsonBody(req, { allowEmpty: true })));
  const gen = await generateInviteCode();
  const row = await adminDb().createInvitation({ adminId: auth.userId, codePrefix: gen.prefix, codeHash: gen.hash, maxUses: body.max_uses, expiresAt: body.expires_at, label: body.note });
  return jsonResponse({ invitation: invitationFromRow(row as unknown as Record<string, never>), code: gen.code, code_shown_once: true }, { status: 201, requestId });
});
