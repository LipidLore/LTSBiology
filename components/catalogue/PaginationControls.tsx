import Link from "@/components/ui/Link";
import { buildHref } from "./params";

/**
 * Keyset pagination (the read API returns only `next_cursor`): "First page" replaces "Previous". Renders nothing when
 * everything fits on one page. Filters in `state` are preserved; only the cursor changes.
 */
export function PaginationControls({ basePath, state, cursor, nextCursor, shown, label = "Pagination" }: {
  basePath: string;
  state: Record<string, string | undefined>;
  cursor?: string;
  nextCursor: string | null;
  shown: number;
  label?: string;
}) {
  if (!cursor && !nextCursor) return null;
  return (
    <nav className="pager" aria-label={label}>
      {cursor ? (
        <Link href={buildHref(basePath, state, { cursor: undefined })} rel="first">
          ← First page
        </Link>
      ) : (
        <span aria-hidden="true" />
      )}
      <span className="pager-count">{shown.toLocaleString("en-US")} on this page</span>
      {nextCursor ? (
        <Link href={buildHref(basePath, state, { cursor: nextCursor })} rel="next">
          Next page →
        </Link>
      ) : (
        <span className="pager-end">End of results</span>
      )}
    </nav>
  );
}
