/** Public UI ordering only. The API's existing score-ranked results are unchanged. */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import { decodeCursor, isUuid } from "../contracts/validators";
import { CONTRIBUTION_SELECT, mapContribution } from "./map";
import { Query, cursorOf, inList, keysetCondition, type SortKey } from "./query";

export const ANSWER_ORDER: SortKey[] = [
  { col: "upvotes", dir: "desc", kind: "number" },
  { col: "created_at", dir: "asc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];
export const ANSWERS_PER_PAGE = 15;

export function decodeAnswerCursor(value: string | string[] | undefined): (string | number)[] | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const c = decodeCursor(value, 3);
  return c && typeof c[0] === "number" && Number.isSafeInteger(c[0]) && c[0] >= 0
    && typeof c[1] === "string" && Number.isFinite(Date.parse(c[1]))
    && typeof c[2] === "string" && isUuid(c[2]) ? c : null;
}

export function uniqueUpvoteLeader<T extends { id: string; upvotes: number }>(ranked: readonly T[], firstPage: boolean): string | null {
  const best = ranked[0];
  return firstPage && best && best.upvotes > 0 && best.upvotes > (ranked[1]?.upvotes ?? 0) ? best.id : null;
}

export async function listProblemAnswers(db: DbClient, problemId: string, cursor: (string | number)[] | null) {
  const q = new Query(CONTRIBUTION_SELECT).eq("problem_id", problemId).eq("type", "ANSWER")
    .filter("parent_contribution_id", "is", "null").order(ANSWER_ORDER).limit(ANSWERS_PER_PAGE + 1);
  if (cursor) q.where(keysetCondition(ANSWER_ORDER, cursor));
  const { rows } = await db.select(PUBLIC_VIEWS.contributions, q.toString());
  const page = rows.slice(0, ANSWERS_PER_PAGE);
  const items = page.map(mapContribution);
  return {
    items,
    leader: uniqueUpvoteLeader(items, !cursor),
    next: rows.length > ANSWERS_PER_PAGE ? cursorOf(page[page.length - 1], ANSWER_ORDER) : null,
  };
}

/** Count public, direct challenges in one bounded query; omit numbers if the count is incomplete. */
export async function countAnswerObjections(db: DbClient, problemId: string, ids: string[]): Promise<Map<string, number> | null> {
  const counts = new Map<string, number>();
  if (!ids.length) return counts;
  const limit = 301;
  const q = new Query("parent_contribution_id").eq("problem_id", problemId).eq("type", "CHALLENGE")
    .filter("parent_contribution_id", "in", inList(ids)).limit(limit);
  const { rows } = await db.select<{ parent_contribution_id: string }>(PUBLIC_VIEWS.contributions, q.toString());
  if (rows.length >= limit) return null;
  for (const { parent_contribution_id: id } of rows) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}
