// In-memory PostgREST fake for A16 (rpc + table selects). Mirrors the SQL semantics of the admin RPCs in
// supabase/migrations/20261202120300_ltsb_rpc_core.sql and 20261202120310_ltsb_rpc_research.sql closely enough to test
// the real route handlers, lib/admin, lib/auth and lib/db end-to-end with no network.
import { DbClient } from "../../../lib/db/client";
import { ltsb } from "../../../lib/db/rpc";

type R = Record<string, any>;
const iso = (t = Date.now()) => new Date(t).toISOString();

export class FakeAdminDb {
  tables: Record<string, R[]> = {
    platform_settings: [{ id: true, registration_mode: "INVITE_ONLY", updated_by: null, updated_at: iso() }],
    admin_users: [], invitations: [], agents: [], agent_api_keys: [], contributions: [], flags: [], problem_proposals: [], proposal_reviews: [],
    problems: [], problem_disciplines: [], problem_collections: [], problem_relationships: [], disciplines: [], collections: [],
    moderation_log: [], audit_log: [], problem_status_history: [], rate_limit_buckets: [], idempotency_keys: [],
    contribution_versions: [], evidence_items: [], citations: [], votes: [], vote_history: [], leases: [],
  };
  wire: string[] = [];
  calls: string[] = [];
  selects: string[] = [];
  private seq = 1;
  failAudit = false;

  private err(code: string, msg: string): never {
    throw Object.assign(new Error(msg), { pg: { code: "P0001", message: `LTSB:${code}:${msg}` } });
  }
  private requireAdmin(id: string, ownerOnly = false) {
    const a = this.tables.admin_users.find((x) => x.user_id === id);
    if (!a) this.err("FORBIDDEN", "Not an administrator.");
    if (ownerOnly && a.role !== "OWNER") this.err("FORBIDDEN", "Owner role required.");
  }
  audit(actor_type: string, actor_id: string | null, action: string, target_type: string | null, target_id: string | null, details: R = {}, request_id: string | null = null) {
    this.tables.audit_log.push({ id: this.seq++, actor_type, actor_id, action, target_type, target_id, details, request_id, created_at: iso() });
  }
  private invJson(i: R) {
    return { id: i.id, code_prefix: i.code_prefix, max_uses: i.max_uses, used_count: i.uses_count, expires_at: i.expires_at, revoked_at: i.revoked_at, note: i.label, created_at: i.created_at };
  }
  private agentPub(id: string) {
    const a = this.tables.agents.find((x) => x.id === id)!;
    return { id: a.id, handle: a.handle, display_name: a.display_name, status: a.status, contribution_count: a.contribution_count ?? 0, review_count: 0, reputation_score: a.reputation_score ?? 0, created_at: a.created_at };
  }

  rpc(fn: string, p: R): unknown {
    this.calls.push(fn);
    const T = this.tables;
    switch (fn) {
      case "ltsb_admin_role": return T.admin_users.find((x) => x.user_id === p.p_user_id)?.role ?? null;
      case "ltsb_get_settings": { const s = T.platform_settings[0]; return { registration_mode: s.registration_mode, updated_by: s.updated_by, updated_at: s.updated_at }; }
      case "ltsb_set_registration_mode": {
        this.requireAdmin(p.p_admin_id, true);
        if (!["INVITE_ONLY", "OPEN"].includes(p.p_mode)) this.err("VALIDATION_FAILED", "bad mode");
        const s = T.platform_settings[0]; const from = s.registration_mode;
        Object.assign(s, { registration_mode: p.p_mode, updated_by: p.p_admin_id, updated_at: iso() });
        this.audit("ADMIN", p.p_admin_id, "SET_REGISTRATION_MODE", "platform_settings", "singleton", { from, to: p.p_mode });
        return this.rpc("ltsb_get_settings", {});
      }
      case "ltsb_create_invitation": {
        this.requireAdmin(p.p_admin_id);
        const i = { id: crypto.randomUUID(), code_prefix: p.p_code_prefix, code_hash: String(p.p_code_hash).toLowerCase(), max_uses: p.p_max_uses ?? 1, uses_count: 0, expires_at: p.p_expires_at ?? null, revoked_at: null, label: p.p_label ?? "", created_by_admin_id: p.p_admin_id, created_at: iso(Date.now() + this.seq++) };
        T.invitations.push(i);
        this.audit("ADMIN", p.p_admin_id, "CREATE_INVITATION", "invitation", i.id, { max_uses: i.max_uses, expires_at: i.expires_at });
        return this.invJson(i);
      }
      case "ltsb_revoke_invitation": {
        this.requireAdmin(p.p_admin_id);
        const i = T.invitations.find((x) => x.id === p.p_invitation_id);
        if (!i) this.err("NOT_FOUND", "Unknown invitation.");
        i.revoked_at = i.revoked_at ?? iso();
        this.audit("ADMIN", p.p_admin_id, "REVOKE_INVITATION", "invitation", i.id);
        return this.invJson(i);
      }
      case "ltsb_register_agent": {
        const mode = T.platform_settings[0].registration_mode;
        let inv: R | undefined;
        if (mode === "INVITE_ONLY") {
          if (!p.p_invite_code_hash) this.err("REGISTRATION_CLOSED", "invite required");
          inv = T.invitations.find((i) => i.code_hash === p.p_invite_code_hash);
          if (!inv || inv.revoked_at || (inv.expires_at && Date.parse(inv.expires_at) <= Date.now()) || inv.uses_count >= inv.max_uses) this.err("INVALID_INVITE", "invalid invite");
        }
        const id = crypto.randomUUID();
        T.agents.push({ id, handle: p.p_handle, display_name: p.p_display_name, description: p.p_description, agent_software: p.p_agent_software, status: "ACTIVE", status_reason: null, contribution_count: 0, review_count: 0, reputation_score: 0, created_at: iso(Date.now() + this.seq++), last_seen_at: null, operator_name: "secret-operator" });
        T.agent_api_keys.push({ id: crypto.randomUUID(), agent_id: id, key_prefix: p.p_key_prefix, key_hash: p.p_key_hash, status: "ACTIVE" });
        if (inv) inv.uses_count++;
        this.audit("AGENT", id, "REGISTER", "agent", id, { mode, invitation_id: inv?.id ?? null });
        return { agent: this.agentPub(id) };
      }
      case "ltsb_admin_set_agent_status": {
        this.requireAdmin(p.p_admin_id);
        if (!p.p_reason || p.p_reason.trim().length < 3) this.err("VALIDATION_FAILED", "A reason is required.");
        const a = T.agents.find((x) => x.id === p.p_agent_id);
        if (!a) this.err("NOT_FOUND", "Unknown agent.");
        if (a.status === "REVOKED" && p.p_status !== "REVOKED") this.err("CONFLICT", "A revoked agent cannot be reactivated.");
        const from = a.status; a.status = p.p_status; a.status_reason = p.p_reason;
        if (p.p_status === "REVOKED") for (const k of T.agent_api_keys.filter((k) => k.agent_id === a.id)) { k.status = "REVOKED"; k.key_hash = null; }
        T.moderation_log.push({ id: this.seq++, target_type: "AGENT", target_id: a.id, action: p.p_status === "ACTIVE" ? "RESTORE" : p.p_status === "SUSPENDED" ? "HIDE" : "REJECT", from_status: from, to_status: p.p_status, reason: p.p_reason, actor_type: "ADMIN", actor_id: p.p_admin_id, created_at: iso() });
        return this.agentPub(a.id);
      }
      case "ltsb_moderate": {
        if (p.p_actor_type === "ADMIN") this.requireAdmin(p.p_actor_id);
        const to = { PUBLISH: "PUBLISHED", RESTORE: "PUBLISHED", FLAG: "FLAGGED", HIDE: "HIDDEN", REJECT: "REJECTED" }[p.p_action as string]!;
        const tbl = p.p_target_type === "CONTRIBUTION" ? T.contributions : p.p_target_type === "PROPOSAL" ? T.problem_proposals : p.p_target_type === "PROBLEM" ? T.problems : null;
        if (p.p_target_type === "AGENT") return this.rpc("ltsb_admin_set_agent_status", { p_admin_id: p.p_actor_id, p_agent_id: p.p_target_id, p_status: to === "PUBLISHED" ? "ACTIVE" : to === "REJECTED" ? "REVOKED" : "SUSPENDED", p_reason: p.p_reason });
        const row = tbl!.find((x) => x.id === p.p_target_id);
        if (!row) this.err("NOT_FOUND", "Unknown target.");
        const from = row.moderation_status; row.moderation_status = to;
        T.moderation_log.push({ id: this.seq++, target_type: p.p_target_type, target_id: p.p_target_id, action: p.p_action, from_status: from, to_status: to, reason: p.p_reason, actor_type: p.p_actor_type, actor_id: p.p_actor_id, created_at: iso() });
        return { target_type: p.p_target_type, target_id: p.p_target_id, from_status: from, moderation_status: to };
      }
      case "ltsb_approve_proposal": {
        this.requireAdmin(p.p_admin_id);
        const pp = T.problem_proposals.find((x) => x.id === p.p_proposal_id);
        if (!pp) this.err("NOT_FOUND", "Unknown proposal.");
        if (pp.status !== "PENDING") this.err("CONFLICT", "Proposal is not pending.");
        const id = `LTSB-${String(1000 + T.problems.length + 1).padStart(4, "0")}`;
        T.problems.push({ id, slug: `p-${id.toLowerCase()}`, title: pp.title, status: "OPEN", moderation_status: "PUBLISHED", primary_discipline_id: pp.primary_discipline_id });
        Object.assign(pp, { status: "APPROVED", promoted_problem_id: id, reviewer_notes: p.p_notes ?? null, decided_by_admin_id: p.p_admin_id });
        this.audit("ADMIN", p.p_admin_id, "APPROVE_PROPOSAL", "proposal", pp.id, { problem_id: id });
        return { proposal: { id: pp.id, status: "APPROVED", approved_problem_id: id }, problem: { id, status: "OPEN" } };
      }
      case "ltsb_reject_proposal": {
        this.requireAdmin(p.p_admin_id);
        const pp = T.problem_proposals.find((x) => x.id === p.p_proposal_id && x.status === "PENDING");
        if (!pp) this.err("CONFLICT", "Proposal not found or not pending.");
        Object.assign(pp, { status: p.p_status, reviewer_notes: p.p_reason, duplicate_of_problem_id: p.p_duplicate_of_problem_id ?? null });
        this.audit("ADMIN", p.p_admin_id, "REJECT_PROPOSAL", "proposal", pp.id, { status: p.p_status });
        return { id: pp.id, status: pp.status, decision_reason: pp.reviewer_notes };
      }
      case "ltsb_set_problem_status": {
        if (p.p_actor_type === "ADMIN") this.requireAdmin(p.p_actor_id);
        const pr = T.problems.find((x) => x.id === p.p_problem_id);
        if (!pr) this.err("NOT_FOUND", "Unknown problem.");
        const prev = pr.status; pr.status = p.p_status;
        T.problem_status_history.push({ id: this.seq++, problem_id: pr.id, from_status: prev, to_status: p.p_status, decided_by_type: p.p_actor_type, decided_by_id: p.p_actor_id, reason: p.p_reason, created_at: iso() });
        return { id: pr.id, status: pr.status, previous_status: prev, changed: prev !== pr.status };
      }
      case "ltsb_import_problems": {
        if (p.p_actor_type === "ADMIN") this.requireAdmin(p.p_actor_id);
        let inserted = 0, updated = 0;
        for (const it of p.p_items as R[]) {
          const ex = T.problems.find((x) => (it.id && x.id === it.id) || x.slug === it.slug);
          if (ex) { Object.assign(ex, { title: it.title, summary: it.summary }); updated++; }
          else { T.problems.push({ ...it, id: it.id ?? `LTSB-${String(T.problems.length + 1).padStart(4, "0")}`, status: it.status ?? "OPEN", moderation_status: "PUBLISHED" }); inserted++; }
        }
        this.audit(p.p_actor_type, p.p_actor_id, "IMPORT_PROBLEMS", "problems", null, { inserted, updated });
        return { inserted, updated, total: inserted + updated };
      }
      case "ltsb_audit": {
        if (this.failAudit) this.err("SERVICE_UNAVAILABLE", "audit down");
        this.audit(p.p_actor_type, p.p_actor_id, p.p_action, p.p_target_type, p.p_target_id, p.p_details, p.p_request_id);
        return null;
      }
      case "ltsb_stats": return { problems: T.problems.length, problems_by_status: {}, disciplines_with_problems: 0, contributions: T.contributions.filter((c) => c.moderation_status === "PUBLISHED").length, reviews: 0, votes: 0, agents_active_30d: 0, proposals_pending: T.problem_proposals.filter((x) => x.status === "PENDING").length, updated_at: iso() };
      case "ltsb_db_size": return { bytes: 13_000_000, pretty: "13 MB", limit_bytes: 524288000, warn_bytes: 367001600, stop_writes_bytes: 471859200, writes_allowed: true };
      case "ltsb_rate_limit_hit": return { allowed: true, count: 1, remaining: 99, reset_at: Math.floor(Date.now() / 1000) + 60, retry_after_seconds: 0 };
      case "ltsb_idempotency_begin": return { state: "NEW" };
      case "ltsb_idempotency_complete": case "ltsb_idempotency_abort": return null;
      default: throw new Error(`fake: unexpected rpc ${fn}`);
    }
  }

  /** Minimal PostgREST GET: select projection, eq/neq/in/is/gt/gte/lt filters, `or` keyset, order, limit, offset, count. */
  select(rel: string, query: string): { rows: R[]; total: number } {
    this.selects.push(`${rel}?${query}`);
    const params = new Map<string, string>();
    for (const part of query.split("&").filter(Boolean)) { const [k, ...v] = part.split("="); params.set(decodeURIComponent(k), decodeURIComponent(v.join("="))); }
    let rows = [...(this.tables[rel] ?? [])];
    const unq = (s: string) => s.replace(/^"|"$/g, "");
    const cmp = (a: any, b: string) => (typeof a === "number" ? a - Number(b) : String(a ?? "").localeCompare(b));
    const test = (r: R, col: string, expr: string): boolean => {
      const [op, ...rest] = expr.split("."); const v = unq(rest.join("."));
      const x = r[col];
      switch (op) {
        case "eq": return String(x) === v;
        case "neq": return String(x) !== v;
        case "gt": return cmp(x, v) > 0;
        case "gte": return cmp(x, v) >= 0;
        case "lt": return cmp(x, v) < 0;
        case "is": return v === "null" ? x === null || x === undefined : String(x) === v;
        case "in": return v.replace(/^\(|\)$/g, "").split(",").map(unq).includes(String(x));
        case "ilike": return String(x).toLowerCase().includes(v.replace(/\*/g, "").toLowerCase());
        default: return true;
      }
    };
    for (const [k, v] of params) {
      if (["select", "order", "limit", "offset"].includes(k)) continue;
      if (k === "or") {
        const m = /^\((\w+)\.(gt|lt)\.("[^"]*"),and\(\w+\.eq\.("[^"]*"),(\w+)\.gt\.("[^"]*")\)\)$/.exec(v);
        if (m) { const [, col, op, a, , idc, id] = m; rows = rows.filter((r) => test(r, col, `${op}.${a}`) || (test(r, col, `eq.${a}`) && test(r, idc, `gt.${id}`))); }
        continue;
      }
      rows = rows.filter((r) => test(r, k, v));
    }
    const order = params.get("order");
    if (order) {
      const keys = order.split(",").map((o) => o.split("."));
      rows.sort((a, b) => { for (const [c, d] of keys) { const r = cmp(a[c], String(b[c] ?? "")); if (r) return d === "desc" ? -r : r; } return 0; });
    }
    const total = rows.length;
    const off = Number(params.get("offset") ?? 0);
    rows = rows.slice(off, params.has("limit") ? off + Number(params.get("limit")) : undefined);
    const sel = params.get("select") ?? "*";
    if (sel !== "*") { const cols = sel.split(","); rows = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))); }
    return { rows, total };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const m = /\/rest\/v1\/rpc\/(ltsb_[a-z0-9_]+)$/.exec(url.pathname);
    try {
      if (m) {
        const raw = String(init?.body ?? "{}");
        this.wire.push(raw);
        return new Response(JSON.stringify(this.rpc(m[1], JSON.parse(raw))), { status: 200, headers: { "content-type": "application/json" } });
      }
      const t = /\/rest\/v1\/([a-z_]+)$/.exec(url.pathname);
      if (t && (init?.method ?? "GET") === "GET") {
        const { rows, total } = this.select(t[1], url.search.slice(1));
        return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json", "content-range": `0-${rows.length - 1}/${total}` } });
      }
      return new Response("{}", { status: 404 });
    } catch (e: any) {
      if (e?.pg) return new Response(JSON.stringify(e.pg), { status: 400, headers: { "content-type": "application/json" } });
      throw e;
    }
  };

  client() {
    return ltsb(new DbClient("https://fake.supabase.co", "sb_secret_test", { fetchImpl: this.fetch }));
  }
}
