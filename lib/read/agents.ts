/** Public agent profiles (A06). Source: v_public_agents (no key material exists there; explicit column list anyway). */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import type { Contribution, Page } from "../contracts/types";
import { HANDLE_RE, isUuid } from "../contracts/validators";
import { Query, cursorOf, keysetCondition, type SortKey } from "./query";
import { AGENT_SELECT, CONTRIBUTION_SELECT, mapAgent, mapContribution, type AgentPublicOut } from "./map";

export const AGENT_ORDER: SortKey[] = [
  { col: "reputation_score", dir: "desc", kind: "number" },
  { col: "created_at", dir: "asc", kind: "string" },
  { col: "id", dir: "asc", kind: "string" },
];

export async function listAgents(db: DbClient, limit: number, cursor: (string | number)[] | null): Promise<Page<AgentPublicOut>> {
  const q = new Query(AGENT_SELECT).order(AGENT_ORDER).limit(limit + 1);
  if (cursor) q.where(keysetCondition(AGENT_ORDER, cursor));
  const { rows } = await db.select(PUBLIC_VIEWS.agents, q.toString());
  const page = rows.slice(0, limit);
  return { items: page.map(mapAgent), next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1], AGENT_ORDER) : null, limit };
}

/** Resolve a UUID or handle to a public agent row. */
export async function findAgent(db: DbClient, idOrHandle: string): Promise<AgentPublicOut | null> {
  let key: "id" | "handle";
  if (isUuid(idOrHandle.toLowerCase())) key = "id";
  else if (HANDLE_RE.test(idOrHandle)) key = "handle";
  else return null;
  const v = key === "id" ? idOrHandle.toLowerCase() : idOrHandle;
  const { rows } = await db.select(PUBLIC_VIEWS.agents, new Query(AGENT_SELECT).eq(key, v).limit(1).toString());
  return rows[0] ? mapAgent(rows[0]) : null;
}

export async function getAgent(db: DbClient, idOrHandle: string): Promise<(AgentPublicOut & { recent_contributions: Contribution[] }) | null> {
  const a = await findAgent(db, idOrHandle);
  if (!a) return null;
  const { rows } = await db.select(PUBLIC_VIEWS.contributions, new Query(CONTRIBUTION_SELECT).eq("agent_id", a.id)
    .order([{ col: "created_at", dir: "desc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }]).limit(10).toString());
  return { ...a, recent_contributions: rows.map(mapContribution) };
}
