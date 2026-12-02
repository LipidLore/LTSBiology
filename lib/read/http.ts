/**
 * Response helpers for public reads (A06): contract Cache-Control tiers, CORS *, weak ETag + If-None-Match -> 304.
 */
import { jsonResponse } from "../api/response";
import { ApiError } from "../api/errors";

/** Cache tiers from API_CONTRACT 1.2. */
export const CACHE = {
  list: { publicSeconds: 30 },
  item: { publicSeconds: 30 },
  stats: { publicSeconds: 60 },
  catalogue: { publicSeconds: 300 },
} as const;

async function etagOf(body: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(buf).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
  return `W/"${hex}"`;
}

function matches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const want = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((t) => {
    const s = t.trim();
    return s === "*" || s.replace(/^W\//, "") === want;
  });
}

/** JSON 200 with public caching and an ETag; returns 304 (no body) when the client already has this representation. */
export async function publicJson(req: Request, requestId: string, body: unknown, cache: { publicSeconds: number }): Promise<Response> {
  const res = jsonResponse(body, { requestId, cache });
  const text = JSON.stringify(body);
  const etag = await etagOf(text);
  if (matches(req.headers.get("if-none-match"), etag)) {
    const headers = new Headers(res.headers);
    headers.delete("content-type");
    headers.set("etag", etag);
    return new Response(null, { status: 304, headers });
  }
  const headers = new Headers(res.headers);
  headers.set("etag", etag);
  headers.set("vary", "Accept-Encoding");
  return new Response(text, { status: 200, headers });
}

export function notFound(what: string): ApiError {
  return new ApiError("NOT_FOUND", `${what} not found.`);
}

/** Only these query parameters are accepted per endpoint (servers reject unknown fields, API_CONTRACT 10). */
export function allowParams(url: URL, allowed: readonly string[]): void {
  for (const k of url.searchParams.keys()) {
    if (!allowed.includes(k)) {
      throw new ApiError("VALIDATION_FAILED", `Unknown query parameter: ${k.slice(0, 40)}.`, { details: [{ field: k.slice(0, 40), issue: "unknown parameter" }] });
    }
  }
}

/** Optional string query parameter with a max length. */
export function strParam(url: URL, name: string, max: number, re?: RegExp): string | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  const s = v.trim();
  if (s === "") return undefined;
  if (s.length > max || (re && !re.test(s))) {
    throw new ApiError("VALIDATION_FAILED", `Invalid ${name}.`, { details: [{ field: name, issue: re ? "invalid format" : `max ${max} characters` }] });
  }
  return s;
}
