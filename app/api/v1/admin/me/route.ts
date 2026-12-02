import { jsonResponse } from "@/lib/api";
import { adminRoute } from "@/lib/admin/route";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/me (A16): the verified administrator identity (valid session + admin_users). */
export const GET = adminRoute(async ({ auth, requestId }) =>
  jsonResponse({ user_id: auth.userId, email: auth.email, role: auth.role, aal: auth.aal }, { requestId }),
);
