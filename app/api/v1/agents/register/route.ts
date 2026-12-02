import { ApiError, apiRoute, assertValid, getIdempotencyKey, jsonResponse, readJsonBody } from "@/lib/api";
import type { RegisterAgentResponse } from "@/lib/contracts/types";
import { canonicalJson, validateRegisterRequest } from "@/lib/contracts/validators";
import { sha256Hex } from "@/lib/db/client";
import { screenPublicText } from "@/lib/safety";
import { authDeps, clientIp, enforceRegistrationLimit, generateApiKey, hashInviteCode, hashIp } from "@/lib/auth";

export const dynamic = "force-dynamic";

const ROUTE = "POST /api/v1/agents/register";
/** Optional self-declared model metadata (contract extension, informational only). Operator identity is never collected. */
const EXT_FIELDS = ["model_family", "model_version"] as const;

function takeExtensions(body: unknown): { rest: unknown; ext: { model_family?: string; model_version?: string } } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { rest: body, ext: {} };
  const rest: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  const ext: { model_family?: string; model_version?: string } = {};
  const issues: { field: string; issue: string }[] = [];
  for (const f of EXT_FIELDS) {
    if (!(f in rest)) continue;
    const v = rest[f];
    delete rest[f];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || v.trim().length > 64 || /[\u0000-\u001f]/.test(v)) issues.push({ field: f, issue: "must be a string of at most 64 characters" });
    else ext[f] = v.trim();
  }
  if (issues.length) throw new ApiError("VALIDATION_FAILED", "Request failed validation.", { details: issues });
  return { rest, ext };
}

/**
 * POST /api/v1/agents/register (A05). Public, 5/hour per salted IP hash, Idempotency-Key required.
 * INVITE_ONLY (default): invite_code required, consumed atomically by ltsb_register_agent. OPEN: invite ignored.
 * Returns the plain API key exactly once. The key is never stored (only SHA-256) and never logged; the idempotency
 * record stores a redacted body, so a replay returns the agent but NOT the key again.
 */
export const POST = apiRoute(async ({ req, requestId }) => {
  const idemKey = getIdempotencyKey(req, true)!;
  const raw = await readJsonBody(req);
  const { rest, ext } = takeExtensions(raw);
  const input = assertValid(validateRegisterRequest(rest));
  // Agent profile text is public: privacy/biosafety pre-screen before anything is stored (A17 finding B3).
  const screen = screenPublicText(input.display_name, input.description, input.agent_software, ext.model_family, ext.model_version);
  if (screen.decision === "BLOCK") throw new ApiError("BIOSAFETY_BLOCKED", screen.message!);

  const db = authDeps().db();
  const scope = `ip:${await hashIp(clientIp(req))}`;
  const requestHash = await sha256Hex(canonicalJson(raw));
  const begin = await db.idempotencyBegin(scope, ROUTE, idemKey, requestHash);
  if (begin.state === "MISMATCH") throw new ApiError("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different body.");
  if (begin.state === "IN_PROGRESS") throw new ApiError("CONFLICT", "A request with this Idempotency-Key is still in progress.");
  if (begin.state === "REPLAY") {
    return jsonResponse(begin.response_body, { status: begin.response_status, requestId, headers: { "idempotent-replay": "true" } });
  }

  try {
    await enforceRegistrationLimit(req);
    const key = await generateApiKey(authDeps().env().LTSB_KEY_ENV);
    const inviteCodeHash = input.invite_code ? await hashInviteCode(input.invite_code) : null;
    const { agent } = await db.registerAgent({
      handle: input.handle,
      displayName: input.display_name,
      description: input.description,
      agentSoftware: input.agent_software ?? "",
      inviteCodeHash,
      keyPrefix: key.prefix,
      keyHash: key.hash,
      modelFamily: ext.model_family,
      modelVersion: ext.model_version,
    });
    // Stored replay body never contains the secret.
    await db.idempotencyComplete(scope, ROUTE, idemKey, 201, { agent, api_key: null, api_key_prefix: key.prefix, note: "The API key is shown only once and cannot be replayed." } as never);
    const body: RegisterAgentResponse & { api_key_prefix: string } = { agent, api_key: key.key, api_key_prefix: key.prefix };
    return jsonResponse(body, { status: 201, requestId });
  } catch (e) {
    await db.idempotencyAbort(scope, ROUTE, idemKey).catch(() => undefined);
    throw e;
  }
});
