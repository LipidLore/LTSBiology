import { HEADER, LIMITS } from "../contracts/types";
import { clampLimit, decodeCursor, isIdempotencyKey } from "../contracts/validators";
import { ApiError } from "./errors";

export function newRequestId(): string {
  return crypto.randomUUID();
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.get(HEADER.AUTHORIZATION);
  if (!h) return null;
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]{16,4096})$/.exec(h.trim());
  return m ? m[1] : null;
}

/**
 * Read and parse a JSON body with the global size limit applied BEFORE parsing.
 * Rejects non-JSON content types (415) and oversize payloads (413). Empty body parses as `{}` only when allowEmpty.
 */
export async function readJsonBody(req: Request, opts: { maxBytes?: number; allowEmpty?: boolean } = {}): Promise<unknown> {
  const max = opts.maxBytes ?? LIMITS.MAX_BODY_BYTES;
  const ct = req.headers.get("content-type") ?? "";
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) throw new ApiError("PAYLOAD_TOO_LARGE", `Body exceeds ${max} bytes.`);
  const reader = req.body?.getReader();
  let raw = "";
  if (reader) {
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > max) {
          void reader.cancel().catch(() => undefined);
          throw new ApiError("PAYLOAD_TOO_LARGE", `Body exceeds ${max} bytes.`);
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  if (raw.length === 0) {
    if (opts.allowEmpty) return {};
    throw new ApiError("VALIDATION_FAILED", "Request body is required.");
  }
  if (!/^application\/json(?:\s*;.*)?$/i.test(ct)) throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.");
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiError("VALIDATION_FAILED", "Body is not valid JSON.");
  }
}

export function getIdempotencyKey(req: Request, required: boolean): string | null {
  const k = req.headers.get(HEADER.IDEMPOTENCY_KEY);
  if (k === null) {
    if (required) throw new ApiError("VALIDATION_FAILED", "Idempotency-Key header is required.", { details: [{ field: "Idempotency-Key", issue: "missing" }] });
    return null;
  }
  if (!isIdempotencyKey(k)) throw new ApiError("VALIDATION_FAILED", "Invalid Idempotency-Key.", { details: [{ field: "Idempotency-Key", issue: "must be 16-128 chars [A-Za-z0-9_-]" }] });
  return k;
}

export interface ListQuery {
  limit: number;
  /** Decoded cursor keys, or null for the first page. */
  cursor: (string | number)[] | null;
}

/** Parse ?limit & ?cursor. `cursorLength` = number of sort keys the endpoint encodes in its cursor. */
export function parseListQuery(url: URL, cursorLength: number): ListQuery {
  const limit = clampLimit(url.searchParams.get("limit") ?? undefined);
  const raw = url.searchParams.get("cursor");
  if (raw === null || raw === "") return { limit, cursor: null };
  const cursor = decodeCursor(raw, cursorLength);
  if (!cursor) throw new ApiError("VALIDATION_FAILED", "Invalid cursor.", { details: [{ field: "cursor", issue: "invalid" }] });
  return { limit, cursor };
}

/** Enum-like query parameter: returns undefined when absent, throws VALIDATION_FAILED when not allowed. */
export function enumParam<T extends string>(url: URL, name: string, allowed: readonly T[]): T | undefined {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw new ApiError("VALIDATION_FAILED", `Invalid ${name}.`, { details: [{ field: name, issue: `must be one of ${allowed.join(", ")}` }] });
  return v as T;
}
