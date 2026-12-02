/** Pure helpers for narrowing and paging search hits (task A11). Unit-tested in tests/unit/A11. */
import { compareHits, pageAfter, type SearchHit } from "@/lib/read/search";
import type { Page } from "@/lib/contracts/types";

/** Keeps hits whose problem is in `allowed` (problem hits by id, contribution hits by problem_id). null = no narrowing. */
export function filterHits(hits: SearchHit[], allowed: Set<string> | null): SearchHit[] {
  const out = allowed === null ? [...hits] : hits.filter((h) => allowed.has(h.kind === "problem" ? h.id : h.problem_id ?? ""));
  return out.sort(compareHits);
}

/** Keyset page over sorted hits. A malformed or foreign cursor falls back to the first page instead of failing. */
export function pageHits(sorted: SearchHit[], limit: number, cursor: string | undefined): Page<SearchHit> {
  try {
    return pageAfter(sorted, limit, cursor ?? null);
  } catch {
    return pageAfter(sorted, limit, null);
  }
}
