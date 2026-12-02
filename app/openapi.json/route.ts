import { buildOpenApi, jsonDoc, originOfRequest } from "@/lib/onboarding";

/** GET /openapi.json — OpenAPI 3.1 description of /api/v1, server URL taken from the request origin (A14). */
export const dynamic = "force-dynamic";

export function GET(req: Request): Response {
  return jsonDoc(buildOpenApi(originOfRequest(req)));
}
