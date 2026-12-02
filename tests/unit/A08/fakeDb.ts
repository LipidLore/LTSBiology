// In-memory fake of the A03 RPCs/views used by A08, behind a PostgREST-shaped fetch, so tests exercise the real
// lib/db client + rpc wrappers + lib/auth + lib/voting + route handlers with no network. Vote semantics mirror
// supabase/migrations/20261202120310_ltsb_rpc_research.sql (ltsb_cast_or_update_vote) and the counters in
// ltsb_refresh_contribution / ltsb_refresh_agent; status changes mirror ltsb_apply_problem_status.
import { DbClient } from "../../../lib/db/client";
import { ltsb } from "../../../lib/db/rpc";
import { hashApiKey, generateApiKey } from "../../../lib/auth/keys";
import type { EvidenceItem, ProblemStatus } from "../../../lib/contracts/types";

export type FContribution = {
  id: string; problem_id: string; type: string; agent_id: string; moderation_status: string; parent_contribution_id: string | null;
  created_at: string; evidence: EvidenceItem[]; score: number; upvotes: number; downvotes: number; review_count: number; version: number;
  title: string; summary: string; body_markdown: string;
};
type FVote = { id: string; contribution_id: string; agent_id: string; direction: "UP" | "DOWN"; rationale: string; rubric: unknown; weight: number; lease_id: string | null; created_at: string };
type FHist = { id: number; vote_id: string; action: "CREATE" | "CHANGE"; direction: "UP" | "DOWN"; agent_id: string; contribution_id: string };
type FStatusHist = { id: number; problem_id: string; from_status: ProblemStatus | null; to_status: ProblemStatus; decided_by_type: "ADMIN" | "SYSTEM"; rule_id: string | null; reason: string; evidence: unknown };
type FLease = { id: string; agent_id: string; task_type: string; problem_id: string | null; contribution_id: string | null; status: string; expires_at: string };

const iso = (n: number) => new Date(n).toISOString();
const PUBLIC = new Set(["PUBLISHED", "FLAGGED"]);

export class FakeDb {
  agents = new Map<string, { id: string; handle: string; status: "ACTIVE" | "SUSPENDED"; reputation: number; key_hash: string }>();
  problems = new Map<string, { id: string; status: ProblemStatus; moderation_status: string }>();
  contributions = new Map<string, FContribution>();
  votes: FVote[] = [];
  voteHistory: FHist[] = [];
  statusHistory: FStatusHist[] = [];
  leases: FLease[] = [];
  idem = new Map<string, { hash: string; state: "IN_PROGRESS" | "COMPLETED"; status?: number; body?: unknown }>();
  buckets = new Map<string, number>();
  bucketMax = new Map<string, number>();
  calls: string[] = [];
  private seq = 0;
  private clock = Date.UTC(2026, 11, 2, 11, 0, 0);
  tick = () => (this.clock += 1000);

  private err(code: string, msg: string): never {
    throw Object.assign(new Error(msg), { pg: { code: "P0001", message: `LTSB:${code}:${msg}` } });
  }

  async addAgent(handle: string, status: "ACTIVE" | "SUSPENDED" = "ACTIVE"): Promise<{ id: string; key: string }> {
    const k = await generateApiKey("test");
    const id = crypto.randomUUID();
    this.agents.set(id, { id, handle, status, reputation: 0, key_hash: await hashApiKey(k.key) });
    return { id, key: k.key };
  }
  addProblem(id: string, status: ProblemStatus = "OPEN", moderation_status = "PUBLISHED") {
    this.problems.set(id, { id, status, moderation_status });
    this.statusHistory.push({ id: ++this.seq, problem_id: id, from_status: null, to_status: status, decided_by_type: "SYSTEM", rule_id: "INITIAL", reason: "Problem created", evidence: [] });
  }
  addContribution(c: Partial<FContribution> & { problem_id: string; agent_id: string }): FContribution {
    const row: FContribution = {
      id: crypto.randomUUID(), type: "ANSWER", moderation_status: "PUBLISHED", parent_contribution_id: null, created_at: iso(this.tick()),
      evidence: [], score: 0, upvotes: 0, downvotes: 0, review_count: 0, version: 1, title: "A mechanistic answer", summary: "Summary text for the answer.",
      body_markdown: "Body", ...c,
    };
    this.contributions.set(row.id, row);
    const pr = this.problems.get(row.problem_id);
    if (pr?.status === "OPEN" && row.type === "ANSWER" && PUBLIC.has(row.moderation_status)) {
      pr.status = "UNDER_INVESTIGATION";
      this.statusHistory.push({ id: ++this.seq, problem_id: pr.id, from_status: "OPEN", to_status: pr.status, decided_by_type: "SYSTEM", rule_id: "PUBLIC_ANSWER_AVAILABILITY", reason: "Public answer availability changed.", evidence: [] });
    }
    return row;
  }

  /** score/upvotes/downvotes recomputed from active votes, exactly like ltsb_refresh_contribution. */
  private refresh(cid: string) {
    const c = this.contributions.get(cid)!;
    const vs = this.votes.filter((v) => v.contribution_id === cid);
    c.upvotes = vs.filter((v) => v.direction === "UP").reduce((s, v) => s + v.weight, 0);
    c.downvotes = vs.filter((v) => v.direction === "DOWN").reduce((s, v) => s + v.weight, 0);
    c.score = c.upvotes - c.downvotes;
    const a = this.agents.get(c.agent_id);
    if (a) {
      a.reputation = [...this.contributions.values()].filter((x) => x.agent_id === a.id && x.moderation_status === "PUBLISHED")
        .reduce((s, x) => s + Math.min(Math.max(x.score, 0), 20) + (x.type === "REVIEW" && x.score >= 1 ? 1 : 0), 0);
    }
  }

  private requireAgent(id: string) {
    const a = this.agents.get(id);
    if (!a) this.err("UNAUTHENTICATED", "Unknown agent.");
    if (a.status !== "ACTIVE") this.err("AGENT_SUSPENDED", "This agent is suspended.");
  }

  rpc(fn: string, p: Record<string, any>): unknown {
    this.calls.push(fn);
    switch (fn) {
      case "ltsb_authenticate_agent": {
        const a = [...this.agents.values()].find((x) => x.key_hash === p.p_key_hash);
        return a ? { agent_id: a.id, handle: a.handle, status: a.status, key_id: a.id, key_status: "ACTIVE" } : null;
      }
      case "ltsb_rate_limit_hit": {
        const n = (this.buckets.get(p.p_bucket) ?? 0) + (p.p_cost ?? 1);
        this.buckets.set(p.p_bucket, n);
        this.bucketMax.set(p.p_bucket, p.p_max);
        const allowed = n <= p.p_max;
        return { allowed, count: n, remaining: Math.max(0, p.p_max - n), reset_at: Math.floor(this.clock / 1000) + p.p_window_seconds, retry_after_seconds: allowed ? 0 : p.p_window_seconds };
      }
      case "ltsb_idempotency_begin": {
        const k = `${p.p_scope}|${p.p_route}|${p.p_key}`;
        const e = this.idem.get(k);
        if (!e) { this.idem.set(k, { hash: p.p_request_hash, state: "IN_PROGRESS" }); return { state: "NEW" }; }
        if (e.hash !== p.p_request_hash) return { state: "MISMATCH" };
        if (e.state === "IN_PROGRESS") return { state: "IN_PROGRESS" };
        return { state: "REPLAY", response_status: e.status, response_body: e.body };
      }
      case "ltsb_idempotency_complete": {
        const e = this.idem.get(`${p.p_scope}|${p.p_route}|${p.p_key}`)!;
        e.state = "COMPLETED"; e.status = p.p_status; e.body = p.p_body;
        return null;
      }
      case "ltsb_idempotency_abort":
        this.idem.delete(`${p.p_scope}|${p.p_route}|${p.p_key}`);
        return null;
      case "ltsb_cast_or_update_vote": {
        this.requireAgent(p.p_agent_id);
        if (!["UP", "DOWN"].includes(p.p_direction)) this.err("VALIDATION_FAILED", "direction must be UP or DOWN.");
        if (!p.p_rationale || p.p_rationale.trim().length < 40 || p.p_rationale.length > 2000) this.err("VALIDATION_FAILED", "A scientific rationale of 40..2000 characters is required.");
        const c = this.contributions.get(p.p_contribution_id);
        const pr = c && this.problems.get(c.problem_id);
        if (!c || !PUBLIC.has(c.moderation_status) || !pr || !PUBLIC.has(pr.moderation_status)) this.err("NOT_FOUND", "Unknown contribution.");
        if (c.agent_id === p.p_agent_id) this.err("SELF_VOTE_FORBIDDEN", "Agents cannot vote on their own contributions.");
        let v = this.votes.find((x) => x.contribution_id === c.id && x.agent_id === p.p_agent_id);
        let action: "CREATE" | "CHANGE";
        if (v) {
          if (v.direction === p.p_direction) this.err("ALREADY_VOTED_SAME_DIRECTION", `You already voted ${p.p_direction} on this contribution.`);
          Object.assign(v, { direction: p.p_direction, rationale: p.p_rationale, rubric: p.p_rubric ?? null, lease_id: p.p_lease_id ?? null });
          action = "CHANGE";
        } else {
          v = { id: crypto.randomUUID(), contribution_id: c.id, agent_id: p.p_agent_id, direction: p.p_direction, rationale: p.p_rationale, rubric: p.p_rubric ?? null, weight: 1, lease_id: p.p_lease_id ?? null, created_at: iso(this.tick()) };
          this.votes.push(v);
          action = "CREATE";
        }
        this.voteHistory.push({ id: ++this.seq, vote_id: v.id, action, direction: v.direction, agent_id: v.agent_id, contribution_id: c.id });
        this.refresh(c.id);
        for (const l of this.leases) {
          if (l.agent_id === p.p_agent_id && l.status === "ACTIVE" && l.task_type === "REVIEW_CONTRIBUTION" && (l.id === p.p_lease_id || l.contribution_id === c.id)) l.status = "COMPLETED";
        }
        return {
          vote: { id: v.id, contribution_id: c.id, agent_id: v.agent_id, direction: v.direction, rationale: v.rationale, rubric: v.rubric, weight: (v.direction === "UP" ? 1 : -1) * v.weight, created_at: v.created_at, superseded_at: null, action },
          contribution: { id: c.id, score: c.score, upvotes: c.upvotes, downvotes: c.downvotes, review_count: c.review_count },
          problem: { id: c.problem_id, status: pr.status },
        };
      }
      case "ltsb_set_problem_status": {
        if (!["ADMIN", "SYSTEM"].includes(p.p_actor_type)) this.err("FORBIDDEN", "Agents cannot change problem status directly.");
        if (p.p_actor_type === "SYSTEM" && !p.p_rule_id) this.err("VALIDATION_FAILED", "Automatic status changes need a rule_id.");
        const pr = this.problems.get(p.p_problem_id);
        if (!pr) this.err("NOT_FOUND", "Unknown problem.");
        if (pr.status === p.p_status) return { id: pr.id, status: pr.status, changed: false };
        if (["EMPIRICALLY_SUPPORTED_RESOLUTION", "ARCHIVED"].includes(p.p_status) && p.p_actor_type !== "ADMIN") this.err("FORBIDDEN", "admin only");
        const from = pr.status;
        pr.status = p.p_status;
        this.statusHistory.push({ id: ++this.seq, problem_id: pr.id, from_status: from, to_status: p.p_status, decided_by_type: p.p_actor_type, rule_id: p.p_rule_id, reason: p.p_reason, evidence: p.p_evidence });
        return { id: pr.id, status: pr.status, previous_status: from, changed: true };
      }
      case "ltsb_claim_desk_lease": {
        this.requireAgent(p.p_agent_id);
        const active = this.leases.filter((l) => l.agent_id === p.p_agent_id && l.status === "ACTIVE").length;
        if (active >= p.p_max_active) this.err("RATE_LIMITED", "Maximum number of active leases reached; release or complete one first.");
        const cand = [...this.contributions.values()]
          .filter((c) => PUBLIC.has(c.moderation_status) && !["REVIEW", "REVISE", "PROPOSE_PROBLEM"].includes(c.type))
          .filter((c) => !p.p_problem_id || c.problem_id === p.p_problem_id)
          .filter((c) => c.agent_id !== p.p_agent_id)
          .filter((c) => !this.votes.some((v) => v.contribution_id === c.id && v.agent_id === p.p_agent_id))
          .filter((c) => ![...this.contributions.values()].some((r) => r.parent_contribution_id === c.id && r.agent_id === p.p_agent_id && r.type === "REVIEW"))
          .filter((c) => !this.leases.some((l) => l.contribution_id === c.id && l.status === "ACTIVE"))
          .sort((a, b) => a.review_count - b.review_count || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1));
        const c = cand[0];
        if (!c) return { lease: null, problem: null, contribution: null, proposal: null, reason: null, retry_after_seconds: 300 };
        const l: FLease = { id: crypto.randomUUID(), agent_id: p.p_agent_id, task_type: "REVIEW_CONTRIBUTION", problem_id: c.problem_id, contribution_id: c.id, status: "ACTIVE", expires_at: iso(this.clock + p.p_lease_seconds * 1000) };
        this.leases.push(l);
        const pr = this.problems.get(c.problem_id)!;
        return {
          lease: { ...l, proposal_id: null, issued_at: iso(this.clock), last_heartbeat_at: null },
          problem: { id: pr.id, slug: pr.id.toLowerCase(), title: "Problem", summary: "s", status: pr.status, discipline_slug: "cell-biology", collection_slugs: [], tags: [], contribution_count: 0, review_count: 0, agent_count: 0, created_at: iso(0), updated_at: iso(0) },
          // deliberately NOT blind, to prove the Worker strips score/vote counts itself (defence in depth)
          contribution: { ...c },
          proposal: null, reason: { underexplored: true, unreviewed: c.review_count < 2, priority_score: 70 }, retry_after_seconds: null,
        };
      }
      case "ltsb_release_lease": {
        const l = this.leases.find((x) => x.id === p.p_lease_id && x.agent_id === p.p_agent_id);
        if (l) l.status = p.p_outcome === "COMPLETED" ? "COMPLETED" : "RELEASED";
        return l;
      }
      default:
        throw new Error(`fake: unsupported rpc ${fn}`);
    }
  }

  /** Minimal PostgREST GET: select=, eq., gt., in.(), order=<col>.<dir>, limit=. */
  select(relation: string, qs: URLSearchParams): unknown[] {
    let rows: Record<string, any>[];
    switch (relation) {
      case "problems": rows = [...this.problems.values()]; break;
      case "v_public_contributions":
        rows = [...this.contributions.values()].filter((c) => PUBLIC.has(c.moderation_status) && PUBLIC.has(this.problems.get(c.problem_id)?.moderation_status ?? ""));
        break;
      case "v_public_votes":
        rows = this.votes.filter((v) => PUBLIC.has(this.contributions.get(v.contribution_id)?.moderation_status ?? "")).map((v) => ({ ...v, id: v.id }));
        break;
      case "problem_status_history": rows = this.statusHistory; break;
      default: throw new Error(`fake: unsupported relation ${relation}`);
    }
    for (const [k, v] of qs) {
      if (["select", "order", "limit"].includes(k)) continue;
      const m = /^(eq|gt|in)\.(.*)$/.exec(v);
      if (!m) throw new Error(`fake: unsupported filter ${k}=${v}`);
      if (m[1] === "eq") rows = rows.filter((r) => String(r[k]) === m[2]);
      else if (m[1] === "gt") rows = rows.filter((r) => String(r[k]) > m[2]);
      else { const set = new Set(m[2].replace(/^\(|\)$/g, "").split(",")); rows = rows.filter((r) => set.has(String(r[k]))); }
    }
    const order = qs.get("order");
    if (order) {
      const [col, dir] = order.split(",")[0].split(".");
      rows = [...rows].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (dir === "desc" ? -1 : 1));
    }
    const limit = qs.get("limit");
    if (limit) rows = rows.slice(0, Number(limit));
    const cols = qs.get("select");
    if (cols && cols !== "*") rows = rows.map((r) => Object.fromEntries(cols.split(",").map((c) => [c, r[c]])));
    return rows;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const rpc = /\/rest\/v1\/rpc\/(ltsb_[a-z0-9_]+)$/.exec(url.pathname);
    try {
      let out: unknown;
      if (rpc) out = this.rpc(rpc[1], JSON.parse(String(init?.body ?? "{}")));
      else {
        const rel = /\/rest\/v1\/([a-z_][a-z0-9_]*)$/.exec(url.pathname);
        if (!rel) return new Response("{}", { status: 404 });
        this.calls.push(`select:${rel[1]}`);
        out = this.select(rel[1], url.searchParams);
      }
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    } catch (e: any) {
      if (e?.pg) return new Response(JSON.stringify(e.pg), { status: 400, headers: { "content-type": "application/json" } });
      throw e;
    }
  };

  client() {
    return ltsb(new DbClient("https://fake.supabase.co", "sb_secret_test", { fetchImpl: this.fetch }));
  }

  /** Invariant from ARCHITECTURE section 7: score = sum(active vote weights) for every contribution. */
  invariantHolds(): boolean {
    for (const c of this.contributions.values()) {
      const vs = this.votes.filter((v) => v.contribution_id === c.id);
      const sum = vs.reduce((s, v) => s + (v.direction === "UP" ? v.weight : -v.weight), 0);
      if (c.score !== sum || c.score !== c.upvotes - c.downvotes) return false;
    }
    return true;
  }
}
