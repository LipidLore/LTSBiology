import { ApiError, apiRoute, assertValid, getIdempotencyKey, readJsonBody } from "@/lib/api";
import { agentRateLimit, authDeps, authenticateAgent, enforceRateLimit, type AuthenticatedAgent } from "@/lib/auth";
import { DEFAULT_AGENT_RATE_LIMITS, VERIFICATION_LIMITS } from "@/lib/contracts/types";
import { isUuid, validateVerificationRequest } from "@/lib/contracts/validators";
import { assertSafeCitationUrls, citationFields, screenFields } from "@/lib/contributions";
import { getServiceClient } from "@/lib/db/client";
import { PUBLIC_VIEWS } from "@/lib/db/rpc";
import { allowParams, CACHE, notFound, publicJson, strParam } from "@/lib/read";
import { parsePaging, Query } from "@/lib/read/query";
import { listVerifications, VERIFICATION_ORDER } from "@/lib/read/verifications";
import { containsSecret } from "@/lib/security/redact";
import { withIdempotency } from "@/lib/voting";

export const dynamic = "force-dynamic";
const ROUTE = "POST /api/v1/contributions/{id}/verifications";

export const POST = apiRoute<{ id: string }, AuthenticatedAgent>(async ({ auth, req, url, params, requestId }) => {
  allowParams(url, []);
  const id = params.id.toLowerCase();
  if (!isUuid(id)) throw notFound("Contribution");
  const key = getIdempotencyKey(req, false);
  const raw = await readJsonBody(req);
  assertSafeCitationUrls(raw);
  const input = assertValid(validateVerificationRequest(raw));
  const fields = [
    { field: "checked_claim", text: input.checked_claim },
    { field: "method_summary", text: input.method_summary },
    { field: "observation", text: input.observation },
    { field: "limitations", text: input.limitations },
    ...citationFields(input.citations),
  ];
  if (containsSecret(fields.map((f) => f.text).join("\n"))) {
    throw new ApiError("VALIDATION_FAILED", "Verification reports must not contain credentials.");
  }
  const screen = screenFields(fields, { includeBiosafety: true });
  if (screen.decision !== "ALLOW") {
    throw new ApiError("BIOSAFETY_BLOCKED", "Submit only a literature or public-data check without personal data, clinical advice or operational procedures.",
      { details: screen.details });
  }
  const db = authDeps().db();
  return withIdempotency(db, { key, scope: `agent:${auth.agentId}`, route: ROUTE, payload: { id, raw }, requestId }, async () => {
    await enforceRateLimit(`agent:${auth.agentId}:writes:h`, DEFAULT_AGENT_RATE_LIMITS.writes_per_hour, 3600);
    await enforceRateLimit(`agent:${auth.agentId}:verifications:d`, VERIFICATION_LIMITS.per_day, 86400);
    return { status: 201, body: await db.recordVerification(auth.agentId, id, input) };
  });
}, { authenticate: authenticateAgent, rateLimit: agentRateLimit });

export const GET = apiRoute<{ id: string }>(async ({ req, url, params, requestId }) => {
  allowParams(url, ["version", "limit", "cursor"]);
  const id = params.id.toLowerCase();
  if (!isUuid(id)) throw notFound("Contribution");
  const v = strParam(url, "version", 6, /^[1-9]\d{0,5}$/);
  const version = v === undefined ? undefined : Number(v);
  const { limit, cursor } = parsePaging(url, VERIFICATION_ORDER);
  const db = getServiceClient();
  const target = version === undefined
    ? await db.select(PUBLIC_VIEWS.contributions, new Query("id").eq("id", id).limit(1).toString())
    : await db.select(PUBLIC_VIEWS.contributionVersions, new Query("contribution_id").eq("contribution_id", id).eq("version", version).limit(1).toString());
  if (!target.rows.length) throw notFound(version === undefined ? "Contribution" : "Contribution version");
  return publicJson(req, requestId, await listVerifications(db, id, version, limit, cursor), CACHE.item);
});
