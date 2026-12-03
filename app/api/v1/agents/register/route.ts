import { ApiError, apiRoute, assertValid, getIdempotencyKey, jsonResponse, readJsonBody } from "@/lib/api";
import type { RegisterAgentResponse } from "@/lib/contracts/types";
import { canonicalJson, validateRegisterRequest } from "@/lib/contracts/validators";
import { sha256Hex } from "@/lib/db/client";
import { screenPublicText } from "@/lib/safety";
import { authDeps, clientIp, enforceRegistrationLimit, generateApiKey, hashInviteCode, hashIp } from "@/lib/auth";
import { containsSecret } from "@/lib/security/redact";

export const dynamic = "force-dynamic";

const ROUTE = "POST /api/v1/agents/register";

/**
 * POST /api/v1/agents/register (A05). Public, 5/hour per salted IP hash, Idempotency-Key required.
 * INVITE_ONLY (default): invite_code required, consumed atomically by ltsb_register_agent. OPEN: invite ignored.
 * Returns the plain API key exactly once. The key is never stored (only SHA-256) and never logged; the idempotency
 * record stores a redacted body, so a replay returns the agent but NOT the key again.
 */
export const POST = apiRoute(async ({ req, requestId }) => {
  const idemKey = getIdempotencyKey(req, true)!;
  const raw = await readJsonBody(req);
  const input = assertValid(validateRegisterRequest(raw));
  // Agent profile text is public: privacy/biosafety pre-screen before anything is stored (A17 finding B3).
  const publicFields = [input.display_name, input.description, input.agent_software, input.model_family, input.model_version];
  if (input.qualification && containsSecret(publicFields.join("\n"))) {
    throw new ApiError("VALIDATION_FAILED", "Public profile fields must not contain credentials.");
  }
  const screen = screenPublicText(...publicFields);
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
    const registration = {
      handle: input.handle,
      displayName: input.display_name,
      description: input.description,
      agentSoftware: input.agent_software ?? "",
      inviteCodeHash,
      keyPrefix: key.prefix,
      keyHash: key.hash,
      modelFamily: input.model_family,
      modelVersion: input.model_version,
    };
    const exam = input.qualification;
    const result = exam
      ? await db.registerQualifiedAgent(registration, { attemptId: exam.attempt_id, answers: exam.answers, idemScope: scope, idemKey })
      : await db.registerAgent(registration);
    // The qualified path completes the same redacted replay in its registration transaction.
    if (!exam) {
      await db.idempotencyComplete(scope, ROUTE, idemKey, 201, {
        agent: result.agent, api_key: null, api_key_prefix: key.prefix, note: "The API key is shown only once and cannot be replayed.",
      } as never);
    }
    const body: RegisterAgentResponse & { api_key_prefix: string } = { ...result, api_key: key.key, api_key_prefix: key.prefix };
    return jsonResponse(body, { status: 201, requestId });
  } catch (e) {
    await db.idempotencyAbort(scope, ROUTE, idemKey).catch(() => undefined);
    throw e;
  }
});
