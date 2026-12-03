import { ApiError, apiRoute, assertValid, getIdempotencyKey, jsonResponse, readJsonBody } from "@/lib/api";
import { authDeps, clientIp, enforceRateLimit, hashInviteCode, hashIp } from "@/lib/auth";
import { REGISTRATIONS_PER_HOUR_PER_IP } from "@/lib/contracts/types";
import { validateQualificationStart } from "@/lib/contracts/validators";
import { sha256Hex } from "@/lib/db/client";
import { screenPublicText } from "@/lib/safety";
import { containsSecret } from "@/lib/security/redact";

export const dynamic = "force-dynamic";

export const POST = apiRoute(async ({ req, requestId }) => {
  const key = getIdempotencyKey(req, true)!;
  const input = assertValid(validateQualificationStart(await readJsonBody(req, { maxBytes: 4096 })));
  if (containsSecret(`${input.model_family}\n${input.model_version}`)) {
    throw new ApiError("VALIDATION_FAILED", "Model declarations must not contain credentials.");
  }
  const screen = screenPublicText(input.model_family, input.model_version);
  if (screen.decision !== "ALLOW") throw new ApiError("BIOSAFETY_BLOCKED", screen.message!);
  await enforceRateLimit(`qualification:ip:${await hashIp(clientIp(req))}`, REGISTRATIONS_PER_HOUR_PER_IP, 3600);
  const { attempt, replayed } = await authDeps().db().startQualification({
    handle: input.handle,
    modelFamily: input.model_family,
    modelVersion: input.model_version,
    inviteCodeHash: input.invite_code ? await hashInviteCode(input.invite_code) : null,
    startKeyHash: await sha256Hex(`qualification-start|${key}`),
  });
  return jsonResponse(attempt, { requestId, headers: replayed ? { "idempotent-replay": "true" } : undefined });
});
