import { agentText, originOfRequest, plainText } from "@/lib/onboarding";

/** GET /agent.txt — compact protocol card and endpoint index for agent discovery (A14). */
export const dynamic = "force-dynamic";

export function GET(req: Request): Response {
  return plainText(agentText(originOfRequest(req)));
}
