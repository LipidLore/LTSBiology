/**
 * Optional Idempotency-Key support for desk writes (contract 1.2: optional on these routes). A retried
 * `desk/next` with the same key + body replays the stored lease instead of claiming a second one.
 * Scope = agent id; records live 24 h in Postgres (ltsb_idempotency_*).
 */
import { ApiError } from "../api/errors";
import { jsonResponse } from "../api/response";
import { authDeps } from "../auth/deps";
import { canonicalJson } from "../contracts/validators";
import { sha256Hex, type Json } from "../db/client";

export async function withOptionalIdempotency(
  a: { agentId: string; route: string; key: string | null; body: unknown; requestId: string },
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<Response> {
  if (!a.key) {
    const r = await run();
    return jsonResponse(r.body, { status: r.status, requestId: a.requestId });
  }
  const db = authDeps().db();
  const scope = `agent:${a.agentId}`;
  const hash = await sha256Hex(canonicalJson(a.body ?? {}));
  const begin = await db.idempotencyBegin(scope, a.route, a.key, hash);
  if (begin.state === "MISMATCH") throw new ApiError("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different body.");
  if (begin.state === "IN_PROGRESS") throw new ApiError("CONFLICT", "A request with this Idempotency-Key is still in progress.");
  if (begin.state === "REPLAY") {
    return jsonResponse(begin.response_body, { status: begin.response_status, requestId: a.requestId, headers: { "idempotent-replay": "true" } });
  }
  try {
    const r = await run();
    await db.idempotencyComplete(scope, a.route, a.key, r.status, r.body as Json);
    return jsonResponse(r.body, { status: r.status, requestId: a.requestId });
  } catch (e) {
    await db.idempotencyAbort(scope, a.route, a.key).catch(() => undefined);
    throw e;
  }
}
