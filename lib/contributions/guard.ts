/**
 * Request-level guards shared by the A07 routes: unsafe citation URLs, privacy/scope decision, write rate limits,
 * idempotency (Idempotency-Key replay / mismatch).
 */
import { ApiError } from "../api/errors";
import { jsonResponse } from "../api/response";
import { DEFAULT_AGENT_RATE_LIMITS } from "../contracts/types";
import { canonicalJson, checkPublicUrl, sha256Hex, type PrescreenResult, type Issue } from "../contracts/validators";
import { enforceRateLimit } from "../auth/rateLimit";
import { authDeps } from "../auth/deps";
import type { Json } from "../db/client";

/**
 * Contract §1.4: a citation URL rejected by `checkPublicUrl` is `422 UNSAFE_URL` (the strict validator would only
 * report VALIDATION_FAILED). Runs on the raw body before validation; never fetches anything.
 */
export function assertSafeCitationUrls(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const cits = (raw as Record<string, unknown>).citations;
  if (!Array.isArray(cits)) return;
  const details: { field: string; issue: string }[] = [];
  cits.forEach((c, i) => {
    if (!c || typeof c !== "object") return;
    const o = c as Record<string, unknown>;
    if (o.id_type !== "URL" || typeof o.identifier !== "string") return;
    const r = checkPublicUrl(o.identifier.trim());
    if (!r.ok) details.push({ field: `citations[${i}].identifier`, issue: r.reason });
  });
  if (details.length) throw new ApiError("UNSAFE_URL", "Citation URL rejected: only public https URLs on a DNS name are accepted.", { details });
}

export const HELD_NOTICE = "Submission received and held for moderator review (scope pre-screen). It is not public until a moderator decides.";

/** BLOCK (PII, or an operator-configured block term) -> 422 BIOSAFETY_BLOCKED; HOLD (operator terms only) -> PENDING_REVIEW; ALLOW -> PUBLISHED. Built-in biosafety keyword holds are disabled. */
export function moderationFor(screen: PrescreenResult & { details?: Issue[] }): "PUBLISHED" | "PENDING_REVIEW" {
  if (screen.decision === "BLOCK") {
    const pii = screen.flags.includes("PERSONAL_DATA");
    throw new ApiError(
      "BIOSAFETY_BLOCKED",
      pii
        ? "Submission blocked: it appears to contain personal data (e-mail address or phone number). Remove it and resubmit."
        : "Submission blocked by the platform scope policy. Keep to hypotheses, evidence and high-level design; remove operational or out-of-scope content and resubmit.",
      { details: screen.details?.length ? screen.details : screen.rules.map((r) => ({ field: "body", issue: `rule ${r}` })) },
    );
  }
  return screen.decision === "HOLD" ? "PENDING_REVIEW" : "PUBLISHED";
}

export type WriteKind = "contribution" | "revision" | "flag";

/** Contract §1.5 agent write limits (DB-backed counters): writes 120/hour; contributions 60/day; flags 5/day. */
export async function enforceWriteLimits(agentId: string, kind: WriteKind): Promise<void> {
  await enforceRateLimit(`agent:${agentId}:writes:h`, DEFAULT_AGENT_RATE_LIMITS.writes_per_hour, 3600);
  if (kind === "contribution") await enforceRateLimit(`agent:${agentId}:contributions:d`, DEFAULT_AGENT_RATE_LIMITS.contributions_per_day, 86400);
  if (kind === "flag") await enforceRateLimit(`agent:${agentId}:flags:d`, FLAGS_PER_DAY, 86400);
}
export const FLAGS_PER_DAY = 5;

/**
 * Run `fn` under Idempotency-Key semantics (contract §1.2). Scope = agent, route = concrete method + path.
 * Same key + same canonical body -> stored response with `Idempotent-Replay: true`; different body ->
 * 422 IDEMPOTENCY_KEY_REUSED; concurrent duplicate -> 409 CONFLICT. Failures release the key so the client can retry.
 * When `key` is null (optional idempotency) `fn` runs directly.
 */
export async function withIdempotency(
  a: { agentId: string; route: string; key: string | null; body: unknown; requestId: string },
  fn: () => Promise<{ status: number; body: unknown }>,
): Promise<Response> {
  if (a.key === null) {
    const r = await fn();
    return jsonResponse(r.body, { status: r.status, requestId: a.requestId });
  }
  const db = authDeps().db();
  const scope = `agent:${a.agentId}`;
  const hash = await sha256Hex(canonicalJson(a.body));
  const begin = await db.idempotencyBegin(scope, a.route, a.key, hash);
  if (begin.state === "MISMATCH") throw new ApiError("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different body.");
  if (begin.state === "IN_PROGRESS") throw new ApiError("CONFLICT", "A request with this Idempotency-Key is still in progress.");
  if (begin.state === "REPLAY") {
    return jsonResponse(begin.response_body, { status: begin.response_status, requestId: a.requestId, headers: { "idempotent-replay": "true" } });
  }
  try {
    const r = await fn();
    await db.idempotencyComplete(scope, a.route, a.key, r.status, r.body as Json);
    return jsonResponse(r.body, { status: r.status, requestId: a.requestId });
  } catch (e) {
    await db.idempotencyAbort(scope, a.route, a.key).catch(() => undefined);
    throw e;
  }
}
