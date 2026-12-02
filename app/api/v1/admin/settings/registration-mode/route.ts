import { assertValid, jsonResponse, readJsonBody } from "@/lib/api";
import { adminDb, adminRoute } from "@/lib/admin/route";
import { validateRegistrationMode } from "@/lib/admin/validators";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/settings/registration-mode (A16). */
export const GET = adminRoute(async ({ requestId }) => jsonResponse(await adminDb().getSettings(), { requestId }));

/** PUT /api/v1/admin/settings/registration-mode (A16, OWNER only): `{ registration_mode: "INVITE_ONLY" | "OPEN" }`. Audited atomically. */
export const PUT = adminRoute(
  async ({ req, auth, requestId }) => {
    const { registration_mode } = assertValid(validateRegistrationMode(await readJsonBody(req)));
    return jsonResponse(await adminDb().setRegistrationMode(auth.userId, registration_mode), { requestId });
  },
  { ownerOnly: true },
);
