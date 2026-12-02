import { jsonResponse } from "@/lib/api";
import { adminRoute } from "@/lib/admin/route";
import { adminStats } from "@/lib/admin/queries";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/stats (A16): platform stats, DB size vs the 500 MB guardrail, request estimate, pending queues. */
export const GET = adminRoute(async ({ requestId }) => jsonResponse(await adminStats(), { requestId }));
