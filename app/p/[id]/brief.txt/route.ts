import { getServiceClient } from "@/lib/db/client";
import { getProblem } from "@/lib/read/problems";
import { notFoundBrief, originOfRequest, plainText, renderBrief } from "@/lib/onboarding";
import { decodeParam } from "@/lib/site";

/**
 * GET /p/{id}/brief.txt — plain-text brief for one public problem, rendered from live Public Read API data (A14).
 * Unknown, hidden or proposed problems -> 404. Database unavailable -> 503 with Retry-After (never internal details).
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const origin = originOfRequest(req);
  const id = decodeParam(String((await ctx.params)?.id ?? "")).trim();
  try {
    const problem = id ? await getProblem(getServiceClient(), id) : null;
    if (!problem) return plainText(notFoundBrief(origin), 404, 60);
    return plainText(renderBrief(problem, origin), 200, 60);
  } catch {
    const res = plainText("Service temporarily unavailable. Retry later.\n", 503, 0);
    res.headers.set("retry-after", "60");
    return res;
  }
}
