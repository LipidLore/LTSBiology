import Link from "./Link";

/** Builds a list URL with `cursor` set (or removed). Other query parameters are preserved. */
export function pageHref(basePath: string, params: Record<string, string | undefined>, cursor?: string | null): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && k !== "cursor") q.set(k, v);
  if (cursor) q.set("cursor", cursor);
  const s = q.toString();
  return s ? `${basePath}?${s}` : basePath;
}

/**
 * Keyset pagination bar. The API only gives a `next_cursor`, so "First page" replaces a previous link.
 * Renders nothing when there is only one page.
 */
export function Pagination({ basePath, params = {}, cursor, nextCursor, shown }: { basePath: string; params?: Record<string, string | undefined>; cursor?: string | null; nextCursor?: string | null; shown?: number }) {
  if (!cursor && !nextCursor) return null;
  return (
    <nav className="pager" aria-label="Pagination">
      {cursor ? (
        <Link href={pageHref(basePath, params, null)} rel="first">
          ← First page
        </Link>
      ) : (
        <span aria-hidden="true" />
      )}
      {shown !== undefined ? <span className="pager-count">{shown.toLocaleString("en-US")} shown</span> : null}
      {nextCursor ? (
        <Link href={pageHref(basePath, params, nextCursor)} rel="next">
          Next page →
        </Link>
      ) : (
        <span className="pager-end">End of results</span>
      )}
    </nav>
  );
}
