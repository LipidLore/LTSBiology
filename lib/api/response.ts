import { encodeCursor } from "../contracts/validators";
import type { Page } from "../contracts/types";

export type CachePolicy = "no-store" | { publicSeconds: number };

export function jsonResponse(body: unknown, opts: { status?: number; requestId: string; cache?: CachePolicy; headers?: Record<string, string> }): Response {
  const cache = opts.cache ?? "no-store";
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-request-id": opts.requestId,
    "cache-control": cache === "no-store" ? "private, no-store" : `public, max-age=${cache.publicSeconds}`,
    ...(cache !== "no-store" ? { "access-control-allow-origin": "*" } : {}),
    ...opts.headers,
  };
  return new Response(JSON.stringify(body), { status: opts.status ?? 200, headers });
}

/**
 * Build a Page<T> from `limit + 1` fetched rows (the extra row proves there is a next page).
 * `cursorKeys(row)` returns the row's sort keys, ending with the primary key.
 */
export function toPage<T>(rows: T[], limit: number, cursorKeys: (row: T) => (string | number)[]): Page<T> {
  const items = rows.slice(0, limit);
  const more = rows.length > limit;
  return { items, next_cursor: more && items.length ? encodeCursor(cursorKeys(items[items.length - 1])) : null, limit };
}
