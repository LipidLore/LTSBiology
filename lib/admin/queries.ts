/**
 * Read models for the admin API (task A16). Reads go through the service-role PostgREST client (`select`) with explicit
 * column allow-lists, so secrets (`agent_api_keys.key_hash`, `invitations.code_hash`, idempotency/rate-limit rows,
 * admin e-mails) are never selected. Every list is keyset-paginated with a deterministic order ending in the primary key.
 */
import type { AgentStatus, Invitation, ModerationStatus, ProposalStatus } from "../contracts/types";
import { encodeCursor } from "../contracts/validators";
import type { Json } from "../db/client";
import { adminDb } from "./route";

export type Row = Record<string, Json>;

/** PostgREST query string; values are URI-encoded (timestamps contain '+'). */
export function qs(params: Record<string, string | number | undefined | null>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
}

const quote = (v: string | number) => `"${String(v).replace(/["\\]/g, "")}"`;

/** Keyset filter for `a <dirA>, id ASC`. dir 'asc' => (a > x) or (a = x and id > y). */
export function keyset(col: string, dir: "asc" | "desc", cursor: (string | number)[] | null, idCol = "id"): Record<string, string> {
  if (!cursor) return {};
  const [a, id] = cursor;
  const op = dir === "asc" ? "gt" : "lt";
  return { or: `(${col}.${op}.${quote(a)},and(${col}.eq.${quote(a)},${idCol}.gt.${quote(id)}))` };
}

export interface PageOut<T> { items: T[]; next_cursor: string | null; limit: number }

export function pageOf<T>(rows: T[], limit: number, keys: (r: T) => (string | number)[]): PageOut<T> {
  const items = rows.slice(0, limit);
  return { items, next_cursor: rows.length > limit && items.length ? encodeCursor(keys(items[items.length - 1])) : null, limit };
}

async function sel<T = Row>(rel: string, params: Record<string, string | number | undefined | null>, count = false) {
  return adminDb().client.select<T>(rel, qs(params), { count });
}

export async function countOf(rel: string, filters: Record<string, string> = {}): Promise<number> {
  const r = await sel(rel, { select: "*", ...filters, limit: 1 }, true);
  return r.count ?? r.rows.length;
}

const inList = (ids: string[]) => `in.(${ids.map((i) => quote(i)).join(",")})`;

/* ------------------------------------------------------------------ invitations */

export interface InvitationAdmin extends Invitation { status: "ACTIVE" | "REVOKED" | "EXPIRED" | "EXHAUSTED"; created_by_admin_id: string | null }

const INVITE_COLS = "id,code_prefix,label,max_uses,uses_count,expires_at,revoked_at,created_at,created_by_admin_id";

export function invitationFromRow(r: Row, nowMs = Date.now()): InvitationAdmin {
  const expires = (r.expires_at as string | null) ?? null;
  const revoked = (r.revoked_at as string | null) ?? null;
  const used = Number(r.uses_count ?? r.used_count ?? 0);
  const max = Number(r.max_uses ?? 1);
  const status = revoked ? "REVOKED" : expires && Date.parse(expires) <= nowMs ? "EXPIRED" : used >= max ? "EXHAUSTED" : "ACTIVE";
  return {
    id: String(r.id), code_prefix: String(r.code_prefix), max_uses: max, used_count: used, expires_at: expires, revoked_at: revoked,
    note: String(r.label ?? r.note ?? ""), created_at: String(r.created_at), status, created_by_admin_id: (r.created_by_admin_id as string | null) ?? null,
  };
}

export async function listInvitations(limit: number, cursor: (string | number)[] | null): Promise<PageOut<InvitationAdmin>> {
  const { rows } = await sel("invitations", { select: INVITE_COLS, order: "created_at.desc,id.asc", limit: limit + 1, ...keyset("created_at", "desc", cursor) });
  const now = Date.now();
  return pageOf(rows.map((r) => invitationFromRow(r, now)), limit, (r) => [r.created_at, r.id]);
}

/* ------------------------------------------------------------------ agents */

const AGENT_COLS = "id,handle,display_name,description,status,status_reason,agent_software,model_family,model_version,contribution_count,review_count,reputation_score,created_at,last_seen_at,registered_with_invitation_id";

export async function listAgents(limit: number, cursor: (string | number)[] | null, status?: AgentStatus, q?: string): Promise<PageOut<Row>> {
  const filters: Record<string, string> = {};
  if (status) filters.status = `eq.${status}`;
  if (q) filters.handle = `ilike.*${q.replace(/[^a-z0-9_-]/gi, "")}*`;
  const { rows } = await sel("agents", { select: AGENT_COLS, ...filters, order: "created_at.desc,id.asc", limit: limit + 1, ...keyset("created_at", "desc", cursor) });
  return pageOf(rows, limit, (r) => [String(r.created_at), String(r.id)]);
}

export async function getAgent(id: string): Promise<Row | null> {
  const { rows } = await sel("agents", { select: AGENT_COLS, id: `eq.${id}`, limit: 1 });
  return rows[0] ?? null;
}

async function handlesFor(ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const { rows } = await sel<{ id: string; handle: string }>("agents", { select: "id,handle", id: inList(uniq), limit: uniq.length });
  return new Map(rows.map((r) => [r.id, r.handle]));
}

/* ------------------------------------------------------------------ moderation queue */

export const QUEUE_STATUSES: ModerationStatus[] = ["PENDING_REVIEW", "FLAGGED"];

const CONTRIB_COLS = "id,problem_id,agent_id,contribution_type,current_version,title,summary,body_markdown,moderation_status,biosafety_flags,flag_count,score,created_at,updated_at";

export async function moderationQueue(kind: "contributions" | "proposals", limit: number, cursor: (string | number)[] | null, status?: ModerationStatus): Promise<PageOut<Row>> {
  const st = status ? `eq.${status}` : `in.(${QUEUE_STATUSES.join(",")})`;
  if (kind === "proposals") {
    const { rows } = await sel("problem_proposals", {
      select: "id,title,status,proposed_by_agent_id,moderation_status,biosafety_flags,statement_markdown,created_at",
      moderation_status: st, order: "created_at.asc,id.asc", limit: limit + 1, ...keyset("created_at", "asc", cursor),
    });
    const handles = await handlesFor(rows.map((r) => String(r.proposed_by_agent_id)));
    const items = rows.map((r) => ({ kind: "PROPOSAL", ...r, agent_handle: handles.get(String(r.proposed_by_agent_id)) ?? null }) as Row);
    return pageOf(items, limit, (r) => [String(r.created_at), String(r.id)]);
  }
  const { rows } = await sel("contributions", { select: CONTRIB_COLS, moderation_status: st, order: "created_at.asc,id.asc", limit: limit + 1, ...keyset("created_at", "asc", cursor) });
  const page = rows.slice(0, limit + 1);
  const ids = page.map((r) => String(r.id));
  const flags = ids.length
    ? (await sel("flags", { select: "id,contribution_id,agent_id,category,reason,created_at", contribution_id: inList(ids), order: "created_at.asc,id.asc", limit: 1000 })).rows
    : [];
  const handles = await handlesFor([...page.map((r) => String(r.agent_id)), ...flags.map((f) => String(f.agent_id))]);
  const items = page.map((r) => ({
    kind: "CONTRIBUTION",
    ...r,
    type: r.contribution_type,
    agent_handle: handles.get(String(r.agent_id)) ?? null,
    flags: flags.filter((f) => f.contribution_id === r.id).map((f) => ({ ...f, agent_handle: handles.get(String(f.agent_id)) ?? null })),
  }) as Row);
  return pageOf(items, limit, (r) => [String(r.created_at), String(r.id)]);
}

/* ------------------------------------------------------------------ proposals */

export async function listProposals(limit: number, cursor: (string | number)[] | null, status: ProposalStatus | undefined): Promise<PageOut<Row>> {
  const filters: Record<string, string> = status ? { status: `eq.${status}` } : {};
  const { rows } = await sel("problem_proposals", {
    select: "id,title,status,scientific_question,statement_markdown,why_it_matters,what_would_count_as_progress,primary_discipline_id,collection_slugs,tags,initial_references,related_problem_ids,justification,duplicate_candidates,reviewer_notes,decided_by_admin_id,decided_at,promoted_problem_id,duplicate_of_problem_id,moderation_status,biosafety_flags,proposed_by_agent_id,created_at",
    ...filters, order: "created_at.asc,id.asc", limit: limit + 1, ...keyset("created_at", "asc", cursor),
  });
  const page = rows.slice(0, limit + 1);
  const ids = page.map((r) => String(r.id));
  const discIds = [...new Set(page.map((r) => String(r.primary_discipline_id)))];
  const [discs, reviews, handles] = await Promise.all([
    discIds.length ? sel<{ id: string; slug: string }>("disciplines", { select: "id,slug", id: inList(discIds), limit: discIds.length }) : Promise.resolve({ rows: [] as { id: string; slug: string }[] }),
    ids.length ? sel<{ proposal_id: string; recommendation: string }>("proposal_reviews", { select: "proposal_id,recommendation", proposal_id: inList(ids), limit: 5000 }) : Promise.resolve({ rows: [] as { proposal_id: string; recommendation: string }[] }),
    handlesFor(page.map((r) => String(r.proposed_by_agent_id))),
  ]);
  const slug = new Map(discs.rows.map((d) => [d.id, d.slug]));
  const items = page.map((r) => {
    const tally = { APPROVE: 0, REJECT: 0, DUPLICATE: 0 } as Record<string, number>;
    for (const v of reviews.rows) if (v.proposal_id === r.id) tally[v.recommendation] = (tally[v.recommendation] ?? 0) + 1;
    return {
      ...r,
      discipline_slug: slug.get(String(r.primary_discipline_id)) ?? null,
      proposer_agent_id: r.proposed_by_agent_id,
      agent_handle: handles.get(String(r.proposed_by_agent_id)) ?? null,
      decision_reason: r.reviewer_notes,
      approved_problem_id: r.promoted_problem_id,
      recommendations: tally,
      recommended_for_approval: tally.APPROVE >= 2 && tally.REJECT === 0,
    } as Row;
  });
  return pageOf(items, limit, (r) => [String(r.created_at), String(r.id)]);
}

/* ------------------------------------------------------------------ audit */

export async function listAudit(source: "audit" | "moderation", limit: number, cursor: (string | number)[] | null, f: { action?: string; target_type?: string; actor_type?: string } = {}): Promise<PageOut<Row>> {
  const filters: Record<string, string> = {};
  if (f.action) filters.action = `eq.${f.action.replace(/[^A-Za-z0-9_]/g, "")}`;
  if (f.target_type) filters.target_type = `eq.${f.target_type.replace(/[^A-Za-z0-9_]/g, "")}`;
  if (f.actor_type) filters.actor_type = `eq.${f.actor_type.replace(/[^A-Z]/g, "")}`;
  if (cursor) filters.id = `lt.${Number(cursor[0])}`;
  const rel = source === "moderation" ? "moderation_log" : "audit_log";
  const cols = source === "moderation"
    ? "id,target_type,target_id,action,from_status,to_status,reason,actor_type,actor_id,biosafety_flags,created_at"
    : "id,actor_type,actor_id,action,target_type,target_id,request_id,details,created_at";
  const { rows } = await sel(rel, { select: cols, ...filters, order: "id.desc", limit: limit + 1 });
  return pageOf(rows, limit, (r) => [Number(r.id)]);
}

/* ------------------------------------------------------------------ stats */

export async function adminStats() {
  const db = adminDb();
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const [stats, size, settings, pendingReview, flagged, hidden, proposalsPending, agentsActive, agentsSuspended, agentsRevoked, invitesOpen, flagsTotal, buckets] = await Promise.all([
    db.stats(),
    db.dbSize(),
    db.getSettings(),
    countOf("contributions", { moderation_status: "eq.PENDING_REVIEW" }),
    countOf("contributions", { moderation_status: "eq.FLAGGED" }),
    countOf("contributions", { moderation_status: "eq.HIDDEN" }),
    countOf("problem_proposals", { status: "eq.PENDING" }),
    countOf("agents", { status: "eq.ACTIVE" }),
    countOf("agents", { status: "eq.SUSPENDED" }),
    countOf("agents", { status: "eq.REVOKED" }),
    countOf("invitations", { revoked_at: "is.null" }),
    countOf("flags"),
    sel<{ hits: number }>("rate_limit_buckets", { select: "hits", window_start: `gte.${since}`, limit: 10000 }),
  ]);
  const requests24h = buckets.rows.reduce((s, b) => s + Number(b.hits ?? 0), 0);
  return {
    platform: stats,
    registration_mode: settings.registration_mode,
    storage: { ...size, used_ratio: size.limit_bytes ? Number((size.bytes / size.limit_bytes).toFixed(4)) : null },
    queues: { contributions_pending_review: pendingReview, contributions_flagged: flagged, contributions_hidden: hidden, proposals_pending: proposalsPending, flags_total: flagsTotal },
    agents: { active: agentsActive, suspended: agentsSuspended, revoked: agentsRevoked },
    invitations_not_revoked: invitesOpen,
    requests_estimate_24h: { counted_requests: requests24h, source: "rate_limit_buckets (rate-limited routes only; lower bound)" },
    generated_at: new Date().toISOString(),
  };
}
