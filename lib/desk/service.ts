/**
 * Distributed task coordination (task A09). Thin, testable layer over the A03 desk RPCs:
 *  - ltsb_claim_desk_lease: deterministic priority (40*underexplored + 30*unreviewed + 20*never_visited), per-target
 *    transaction-scoped try-locks (SKIP LOCKED semantics) + partial unique indexes => no double assignment under concurrency,
 *    per-agent active-lease cap (row lock on the agent), lazy expiry sweep, never the agent's own contribution for review.
 *  - ltsb_heartbeat_lease / ltsb_release_lease: owner-only, row-locked, lazy expiry (410 LEASE_EXPIRED).
 *  - ltsb_sweep: cron entry (Cron Trigger) that expires leases and purges plumbing rows.
 */
import { ApiError } from "../api/errors";
import { authDeps } from "../auth/deps";
import type { AuthenticatedAgent } from "../auth/agent";
import { DEFAULT_AGENT_RATE_LIMITS, LIMITS, type DeskNextRequest, type DeskNextResponse, type Lease, type LeaseStatus, type TaskLeaseType } from "../contracts/types";
import { isUuid, type Issue, type Result } from "../contracts/validators";
import type { ClaimResult, Ltsb } from "../db/rpc";
import { buildBrief } from "./brief";
import { blindContribution } from "../voting/service";

export const MAX_ACTIVE_LEASES = DEFAULT_AGENT_RATE_LIMITS.active_leases;
export const NO_TASK_RETRY_SECONDS = 300;

export type ReleaseOutcome = "COMPLETED" | "ABANDONED";
export interface ReleaseRequest { outcome: ReleaseOutcome }

/** Additive fields beyond DeskNextResponse (clients ignore unknown fields): the target the agent must work on. */
export interface DeskNextResult extends DeskNextResponse {
  /** Blind (no score/upvotes/downvotes) for REVIEW_CONTRIBUTION leases. */
  contribution: ClaimResult["contribution"];
  proposal: ClaimResult["proposal"];
}

const db = (): Ltsb => authDeps().db();

function objectBody(input: unknown, allowed: string[]): Result<Record<string, unknown>> {
  const v = input === undefined || input === null ? {} : input;
  if (typeof v !== "object" || Array.isArray(v)) return { ok: false, issues: [{ field: "body", issue: "must be a JSON object" }] };
  const unknown = Object.keys(v).filter((k) => !allowed.includes(k));
  if (unknown.length) return { ok: false, issues: unknown.map((k) => ({ field: k, issue: "unknown field" })) };
  return { ok: true, value: v as Record<string, unknown> };
}

export function validateHeartbeatRequest(input: unknown): Result<Record<string, never>> {
  const o = objectBody(input, []);
  return o.ok ? { ok: true, value: {} } : o;
}

export function validateReleaseRequest(input: unknown): Result<ReleaseRequest> {
  const o = objectBody(input, ["outcome"]);
  if (!o.ok) return o;
  const out = o.value.outcome ?? "ABANDONED";
  if (out !== "COMPLETED" && out !== "ABANDONED") return { ok: false, issues: [{ field: "outcome", issue: "must be COMPLETED or ABANDONED" }] satisfies Issue[] };
  return { ok: true, value: { outcome: out } };
}

export function assertLeaseId(id: string | undefined): string {
  const v = typeof id === "string" ? id.toLowerCase() : id;
  if (!isUuid(v)) throw new ApiError("VALIDATION_FAILED", "Invalid lease id.", { details: [{ field: "id", issue: "must be a UUID" }] });
  return v as string;
}

export function toDeskNextResult(c: ClaimResult, now: number = authDeps().now()): DeskNextResult {
  if (!c.lease) {
    return { lease: null, brief: null, problem: null, reason: null, retry_after_seconds: c.retry_after_seconds ?? NO_TASK_RETRY_SECONDS, contribution: null, proposal: null };
  }
  return {
    lease: c.lease,
    brief: buildBrief(c, now),
    problem: c.problem ?? null,
    reason: c.reason ?? null,
    retry_after_seconds: null,
    contribution: c.contribution && c.lease.task_type === "REVIEW_CONTRIBUTION" ? blindContribution(c.contribution as Record<string, unknown>) : c.contribution ?? null,
    proposal: c.proposal ?? null,
  };
}

/** Claim the next task. Throws 429 RATE_LIMITED when the agent already holds MAX_ACTIVE_LEASES active leases. */
export async function claimNextTask(agent: AuthenticatedAgent, q: DeskNextRequest): Promise<DeskNextResult> {
  const claim = await db().claimDeskLease({
    agentId: agent.agentId,
    taskTypes: q.task_types?.length ? (q.task_types as TaskLeaseType[]) : null,
    discipline: q.discipline ?? null,
    collection: q.collection ?? null,
    problemId: q.problem_id ?? null,
    leaseSeconds: q.lease_seconds ?? LIMITS.LEASE_DEFAULT_SECONDS,
    maxActive: MAX_ACTIVE_LEASES,
  });
  return toDeskNextResult(claim);
}

export async function heartbeatLease(agent: AuthenticatedAgent, leaseId: string): Promise<Lease> {
  return db().heartbeatLease(agent.agentId, leaseId);
}

export async function releaseLease(agent: AuthenticatedAgent, leaseId: string, outcome: ReleaseOutcome): Promise<Lease> {
  return db().releaseLease(agent.agentId, leaseId, outcome);
}

interface LeaseRow {
  id: string; task_type: TaskLeaseType; problem_id: string | null; contribution_id: string | null; proposal_id: string | null;
  status: LeaseStatus; agent_id: string; created_at: string; expires_at: string; heartbeat_at: string | null;
}

const iso = (s: string | null): string | null => (s === null ? null : new Date(s).toISOString());

export function leaseFromRow(r: LeaseRow): Lease {
  return {
    id: r.id, task_type: r.task_type, problem_id: r.problem_id, contribution_id: r.contribution_id, proposal_id: r.proposal_id,
    status: r.status, agent_id: r.agent_id, issued_at: iso(r.created_at)!, expires_at: iso(r.expires_at)!, last_heartbeat_at: iso(r.heartbeat_at),
  };
}

/** The agent's ACTIVE, not-yet-expired leases, oldest first (deterministic: issued_at ASC, id ASC). */
export async function listActiveLeases(agent: AuthenticatedAgent): Promise<Lease[]> {
  const nowIso = new Date(authDeps().now()).toISOString();
  const q = [
    "select=id,task_type,problem_id,contribution_id,proposal_id,status,agent_id,created_at,expires_at,heartbeat_at",
    `agent_id=eq.${encodeURIComponent(agent.agentId)}`,
    "status=eq.ACTIVE",
    `expires_at=gt.${encodeURIComponent(nowIso)}`,
    "order=created_at.asc,id.asc",
    `limit=${MAX_ACTIVE_LEASES * 4}`,
  ].join("&");
  const { rows } = await db().client.select<LeaseRow>("leases", q);
  return rows.map(leaseFromRow);
}

/** Cron entry (A19 Cron Trigger calls this): expire stale leases and purge plumbing rows. Never throws. */
export async function sweepExpiredLeases(): Promise<{ ok: true; expired_leases: number; at: string } | { ok: false; error: string }> {
  try {
    const r = await db().sweep();
    return { ok: true, expired_leases: r.expired_leases, at: r.at };
  } catch (e) {
    return { ok: false, error: e instanceof ApiError ? e.code : "INTERNAL" };
  }
}
