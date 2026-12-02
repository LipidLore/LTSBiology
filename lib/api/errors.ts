import { ERROR_HTTP_STATUS, type ApiErrorBody, type ErrorCode } from "../contracts/types";
import type { Issue } from "../contracts/validators";

/** Throw from any handler; `apiRoute` turns it into the contract error body. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details?: Issue[];
  readonly retryAfterSeconds?: number;
  constructor(code: ErrorCode, message: string, opts: { details?: Issue[]; retryAfterSeconds?: number } = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = opts.details;
    this.retryAfterSeconds = opts.retryAfterSeconds;
  }
}

export function errorBody(err: ApiError, requestId: string): ApiErrorBody {
  const e: ApiErrorBody["error"] = { code: err.code, message: err.message, request_id: requestId };
  if (err.details?.length) e.details = err.details;
  if (err.retryAfterSeconds !== undefined) e.retry_after_seconds = err.retryAfterSeconds;
  return { error: e };
}

export function errorResponse(err: ApiError, requestId: string): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  };
  if (err.retryAfterSeconds !== undefined) headers["retry-after"] = String(err.retryAfterSeconds);
  return new Response(JSON.stringify(errorBody(err, requestId)), { status: ERROR_HTTP_STATUS[err.code], headers });
}

/** Turn a failed validator Result into a thrown VALIDATION_FAILED. */
export function assertValid<T>(r: { ok: true; value: T } | { ok: false; issues: Issue[] }): T {
  if (r.ok) return r.value;
  throw new ApiError("VALIDATION_FAILED", "Request failed validation.", { details: r.issues });
}
