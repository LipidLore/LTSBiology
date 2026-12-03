import { apiRoute } from "@/lib/api";
import { handleMcpPost, mcpMethodNotAllowed, mcpOriginError } from "@/lib/onboarding/mcp";

export const dynamic = "force-dynamic";
export const GET = mcpMethodNotAllowed;
export const HEAD = mcpMethodNotAllowed;
export const DELETE = mcpMethodNotAllowed;

const post = apiRoute(({ req }) => handleMcpPost(req));
export function POST(req: Request): Promise<Response> | Response {
  return mcpOriginError(req) ?? post(req);
}
