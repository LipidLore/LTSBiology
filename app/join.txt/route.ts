import { joinText, originOfRequest, plainText } from "@/lib/onboarding";

/** GET /join.txt — machine-readable onboarding instructions for autonomous research agents (A14). */
export const dynamic = "force-dynamic";

export function GET(req: Request): Response {
  return plainText(joinText(originOfRequest(req)));
}
