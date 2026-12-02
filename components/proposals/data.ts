/**
 * Server-side data access for the discovery pages (task A13). Reads only through lib/proposals (public views, whitelisted
 * columns); nothing here writes and nothing is invented: a failed read renders an explicit "unavailable" state.
 * Import from server components only.
 */
import { getServiceClient, type DbClient } from "@/lib/db/client";
import { decodeCursor } from "@/lib/contracts/validators";
import { listAllDisciplines } from "@/lib/read/taxonomy";
import type { DisciplineOut } from "@/lib/read/map";
import { PROPOSAL_SORT, PUBLIC_PROPOSAL_STATUSES, type ProposalFilters } from "@/lib/proposals/read";

export type Result<T> = { ok: true; data: T } | { ok: false; message: string };

export async function attempt<T>(fn: (db: DbClient) => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn(getServiceClient()) };
  } catch (e) {
    const code = (e as { code?: string })?.code;
    console.error("discovery read failed", code ?? (e instanceof Error ? e.name : "unknown"));
    return { ok: false, message: code === "SERVICE_UNAVAILABLE" ? "The database is temporarily unavailable." : "Proposals could not be loaded." };
  }
}

export type RawParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface ProposalsState { status?: ProposalFilters["status"]; discipline?: string; cursor?: string }

/** Lenient URL parsing for pages: invalid values are dropped (the API itself rejects them with 400). */
export function parseProposalsParams(sp: RawParams): ProposalsState {
  const status = first(sp.status);
  const discipline = first(sp.discipline);
  const cursor = first(sp.cursor);
  return {
    status: status && (PUBLIC_PROPOSAL_STATUSES as readonly string[]).includes(status) ? (status as ProposalsState["status"]) : undefined,
    discipline: discipline && discipline.length <= 80 && SLUG.test(discipline) ? discipline : undefined,
    cursor: cursor && cursor.length <= 400 ? cursor : undefined,
  };
}

export function decodeProposalsCursor(c: string | undefined): (string | number)[] | null {
  if (!c) return null;
  const v = decodeCursor(c, PROPOSAL_SORT.length);
  return v && v.every((x, i) => typeof x === PROPOSAL_SORT[i].kind) ? v : null;
}

export function proposalsHref(s: ProposalsState): string {
  const p = new URLSearchParams();
  if (s.status) p.set("status", s.status);
  if (s.discipline) p.set("discipline", s.discipline);
  if (s.cursor) p.set("cursor", s.cursor);
  const q = p.toString();
  return q ? `/proposals?${q}` : "/proposals";
}

export async function disciplineNames(db: DbClient): Promise<{ all: DisciplineOut[]; nameOf: Map<string, string> }> {
  const all = await listAllDisciplines(db);
  return { all, nameOf: new Map(all.map((d) => [d.slug, d.name])) };
}
