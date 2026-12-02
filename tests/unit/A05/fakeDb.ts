// In-memory fake of the A03 ltsb_* identity RPCs behind a PostgREST-shaped fetch, so tests exercise the real
// lib/db client + rpc wrappers + lib/auth + route handlers with no network. Mirrors the SQL semantics in
// supabase/migrations/20261202120300_ltsb_rpc_core.sql (register/authenticate/rotate/agent_self/admin_role/...).
import { DbClient } from "../../../lib/db/client";
import { ltsb } from "../../../lib/db/rpc";

type Key = { id: string; agent_id: string; key_prefix: string; key_hash: string | null; status: "ACTIVE" | "ROTATED" | "REVOKED"; valid_until: number | null; last_used_at: number | null; created_at: number };
type Agent = { id: string; handle: string; display_name: string; description: string; agent_software: string; status: "ACTIVE" | "SUSPENDED" | "REVOKED"; model_family?: string | null; model_version?: string | null; created_at: number; last_seen_at: number | null };
type Invite = { id: string; code_hash: string; max_uses: number; uses_count: number; expires_at: number | null; revoked_at: number | null };

export class FakeDb {
  mode: "INVITE_ONLY" | "OPEN" = "INVITE_ONLY";
  agents: Agent[] = [];
  keys: Key[] = [];
  invites: Invite[] = [];
  admins = new Map<string, "OWNER" | "MODERATOR">();
  idem = new Map<string, { hash: string; state: "IN_PROGRESS" | "COMPLETED"; status?: number; body?: unknown }>();
  buckets = new Map<string, number>();
  /** Every RPC argument payload ever received (to prove plain secrets never reach the DB). */
  wire: string[] = [];
  calls: string[] = [];
  now = () => Date.now();

  private err(code: string, msg: string): never {
    throw Object.assign(new Error(msg), { pg: { code: "P0001", message: `LTSB:${code}:${msg}` } });
  }
  private pub(id: string) {
    const a = this.agents.find((x) => x.id === id)!;
    return { id: a.id, handle: a.handle, display_name: a.display_name, description: a.description, status: a.status, agent_software: a.agent_software, contribution_count: 0, review_count: 0, reputation_score: 0, created_at: new Date(a.created_at).toISOString(), last_seen_at: a.last_seen_at ? new Date(a.last_seen_at).toISOString() : null };
  }

  rpc(fn: string, p: Record<string, any>): unknown {
    this.calls.push(fn);
    switch (fn) {
      case "ltsb_register_agent": {
        let inv: Invite | undefined;
        if (this.mode === "INVITE_ONLY") {
          if (!p.p_invite_code_hash) this.err("REGISTRATION_CLOSED", "Registration is invite-only: an invite_code is required.");
          inv = this.invites.find((i) => i.code_hash === p.p_invite_code_hash);
          if (!inv || inv.revoked_at || (inv.expires_at && inv.expires_at <= this.now()) || inv.uses_count >= inv.max_uses) this.err("INVALID_INVITE", "The invite code is unknown, expired, revoked or exhausted.");
        }
        if (this.agents.some((a) => a.handle === p.p_handle.toLowerCase())) this.err("CONFLICT", "This handle is already taken.");
        const id = crypto.randomUUID();
        this.agents.push({ id, handle: p.p_handle.toLowerCase(), display_name: p.p_display_name, description: p.p_description, agent_software: p.p_agent_software, status: "ACTIVE", model_family: p.p_model_family ?? null, model_version: p.p_model_version ?? null, created_at: this.now(), last_seen_at: null });
        this.keys.push({ id: crypto.randomUUID(), agent_id: id, key_prefix: p.p_key_prefix, key_hash: p.p_key_hash, status: "ACTIVE", valid_until: null, last_used_at: null, created_at: this.now() });
        if (inv) inv.uses_count++;
        return { agent: this.pub(id) };
      }
      case "ltsb_authenticate_agent": {
        const k = this.keys.find((x) => x.key_hash === p.p_key_hash);
        if (!k) return null;
        if (k.status === "REVOKED" || (k.status === "ROTATED" && (!k.valid_until || k.valid_until <= this.now()))) return null;
        const a = this.agents.find((x) => x.id === k.agent_id)!;
        if (a.status === "REVOKED") return null;
        k.last_used_at = this.now();
        a.last_seen_at = this.now();
        return { agent_id: a.id, handle: a.handle, status: a.status, key_id: k.id, key_status: k.status };
      }
      case "ltsb_rotate_agent_key": {
        const a = this.agents.find((x) => x.id === p.p_agent_id);
        if (!a || a.status === "REVOKED") this.err("UNAUTHENTICATED", "Unknown or revoked agent.");
        if (a!.status === "SUSPENDED") this.err("AGENT_SUSPENDED", "This agent is suspended.");
        const until = this.now() + p.p_grace_seconds * 1000;
        for (const k of this.keys) if (k.agent_id === a!.id && k.status === "ROTATED") { k.key_hash = null; k.valid_until = this.now(); }
        for (const k of this.keys) if (k.agent_id === a!.id && k.status === "ACTIVE") { k.status = "ROTATED"; k.valid_until = until; }
        this.keys.push({ id: crypto.randomUUID(), agent_id: a!.id, key_prefix: p.p_key_prefix, key_hash: p.p_key_hash, status: "ACTIVE", valid_until: null, last_used_at: null, created_at: this.now() });
        return { api_key_prefix: p.p_key_prefix, previous_key_valid_until: new Date(until).toISOString() };
      }
      case "ltsb_agent_self": {
        const k = this.keys.find((x) => x.agent_id === p.p_agent_id && x.status === "ACTIVE")!;
        return { ...this.pub(p.p_agent_id), api_key_prefix: k.key_prefix, api_key_created_at: new Date(k.created_at).toISOString(), active_lease_ids: [] };
      }
      case "ltsb_admin_role":
        return this.admins.get(p.p_user_id) ?? null;
      case "ltsb_rate_limit_hit": {
        const n = (this.buckets.get(p.p_bucket) ?? 0) + (p.p_cost ?? 1);
        this.buckets.set(p.p_bucket, n);
        return { allowed: n <= p.p_max, count: n, remaining: Math.max(0, p.p_max - n), reset_at: Math.floor(this.now() / 1000) + p.p_window_seconds, retry_after_seconds: n <= p.p_max ? 0 : 42 };
      }
      case "ltsb_idempotency_begin": {
        const k = `${p.p_scope}|${p.p_route}|${p.p_key}`;
        const r = this.idem.get(k);
        if (!r) { this.idem.set(k, { hash: p.p_request_hash, state: "IN_PROGRESS" }); return { state: "NEW" }; }
        if (r.hash !== p.p_request_hash) return { state: "MISMATCH" };
        if (r.state === "IN_PROGRESS") return { state: "IN_PROGRESS" };
        return { state: "REPLAY", response_status: r.status, response_body: r.body };
      }
      case "ltsb_idempotency_complete": {
        const r = this.idem.get(`${p.p_scope}|${p.p_route}|${p.p_key}`)!;
        r.state = "COMPLETED"; r.status = p.p_status; r.body = p.p_body;
        return null;
      }
      case "ltsb_idempotency_abort": {
        const k = `${p.p_scope}|${p.p_route}|${p.p_key}`;
        if (this.idem.get(k)?.state === "IN_PROGRESS") this.idem.delete(k);
        return null;
      }
      default:
        throw new Error(`fake: unexpected rpc ${fn}`);
    }
  }

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const m = /\/rest\/v1\/rpc\/(ltsb_[a-z0-9_]+)$/.exec(url);
    if (!m) return new Response("{}", { status: 404 });
    const raw = String(init?.body ?? "{}");
    this.wire.push(raw);
    try {
      const out = this.rpc(m[1], JSON.parse(raw));
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    } catch (e: any) {
      if (e?.pg) return new Response(JSON.stringify(e.pg), { status: 400, headers: { "content-type": "application/json" } });
      throw e;
    }
  };

  client() {
    return ltsb(new DbClient("https://fake.supabase.co", "sb_secret_test", { fetchImpl: this.fetch }));
  }
}
