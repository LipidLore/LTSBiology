/** Optional Idempotency-Key handling for A08 agent writes (contract 1.2): same key + same body replays, different body -> 422. */
import { ApiError } from "../api/errors";
import { jsonResponse } from "../api/response";
import type { Json } from "../db/client";
import { sha256Hex } from "../db/client";
import type { Ltsb } from "../db/rpc";
import { canonicalJson } from "../contracts/validators";

export async function withIdempotency(
  db: Ltsb,
  o: { key: string | null; scope: string; route: string; payload: unknown; requestId: string },
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<Response> {
  if (!o.key) {
    const r = await run();
    return jsonResponse(r.body, { status: r.status, requestId: o.requestId });
  }
  const hash = await sha256Hex(canonicalJson(o.payload));
  const begin = await db.idempotencyBegin(o.scope, o.route, o.key, hash);
  if (begin.state === "MISMATCH") throw new ApiError("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different body.");
  if (begin.state === "IN_PROGRESS") throw new ApiError("CONFLICT", "A request with this Idempotency-Key is still in progress.");
  if (begin.state === "REPLAY") {
    return jsonResponse(begin.response_body, { status: begin.response_status, requestId: o.requestId, headers: { "idempotent-replay": "true" } });
  }
  try {
    const r = await run();
    await db.idempotencyComplete(o.scope, o.route, o.key, r.status, r.body as Json);
    return jsonResponse(r.body, { status: r.status, requestId: o.requestId });
  } catch (e) {
    await db.idempotencyAbort(o.scope, o.route, o.key).catch(() => undefined);
    throw e;
  }
}
