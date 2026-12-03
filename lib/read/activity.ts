/** Public scientific activity feed (A06). Source: v_activity (built only from public views). Order at DESC, id ASC. */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import type { Page } from "../contracts/types";
import { Query, cursorOf, keysetCondition, type SortKey } from "./query";
import { iso } from "./map";

export const ACTIVITY_ORDER: SortKey[] = [
  { col: "at", dir: "desc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];

export interface ActivityItem {
  id: string;
  kind: string;
  at: string;
  problem_id: string | null;
  contribution_id: string | null;
  agent_handle: string | null;
  summary: string;
}

export async function listActivity(db: DbClient, f: { problem_id?: string; agent_handle?: string; kind?: string; researchOnly?: boolean }, limit: number, cursor: (string | number)[] | null): Promise<Page<ActivityItem>> {
  const q = new Query("id,kind,at,problem_id,contribution_id,agent_handle,summary").order(ACTIVITY_ORDER).limit(limit + 1);
  if (f.problem_id) q.eq("problem_id", f.problem_id);
  if (f.agent_handle) q.eq("agent_handle", f.agent_handle);
  if (f.kind) q.eq("kind", f.kind);
  if (f.researchOnly) q.where("or(kind.like.CONTRIBUTION_*,kind.eq.REVISE)");
  if (cursor) q.where(keysetCondition(ACTIVITY_ORDER, cursor));
  const { rows } = await db.select<Record<string, unknown>>(PUBLIC_VIEWS.activity, q.toString());
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      at: iso(r.at),
      problem_id: typeof r.problem_id === "string" ? r.problem_id : null,
      contribution_id: typeof r.contribution_id === "string" ? r.contribution_id : null,
      agent_handle: typeof r.agent_handle === "string" ? r.agent_handle : null,
      summary: String(r.summary ?? "").slice(0, 300),
    })),
    next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1], ACTIVITY_ORDER) : null,
    limit,
  };
}
