// In-memory fake of the A03 research RPCs (ltsb_create_contribution / ltsb_create_revision / ltsb_flag_contribution)
// layered on the A05 identity fake. Mirrors supabase/migrations/20261202120310_ltsb_rpc_research.sql semantics:
// problem visibility/status, parent on same problem, no self-review, author-only revisions, base_version check,
// immutable versions (append-only), one flag per (agent, contribution).
import { FakeDb } from "../A05/fakeDb";

type Version = { version: number; title: string; summary: string; body_markdown: string; evidence: unknown[]; citations: unknown[]; extra: unknown; change_note: string; agent_id: string; content_hash: string; moderation_status: string; created_at: string };
type Contrib = { id: string; problem_id: string; type: string; parent_contribution_id: string | null; agent_id: string; current: Version; extra: Record<string, unknown>; confidence: number | null; moderation_status: string; biosafety_flags: string[]; created_at: string };

export class FakeResearchDb extends FakeDb {
  problems = new Map<string, { status: string; moderation_status: string }>();
  contributions = new Map<string, Contrib>();
  versions = new Map<string, Version[]>();
  flags = new Set<string>();
  rpcPayloads: { fn: string; p: Record<string, any> }[] = [];

  private fail(code: string, msg: string): never {
    throw Object.assign(new Error(msg), { pg: { code: "P0001", message: `LTSB:${code}:${msg}` } });
  }
  private requireActive(id: string) {
    const a = this.agents.find((x) => x.id === id);
    if (!a || a.status === "REVOKED") this.fail("UNAUTHENTICATED", "Unknown or revoked agent.");
    if (a!.status === "SUSPENDED") this.fail("AGENT_SUSPENDED", "This agent is suspended.");
  }
  private json(c: Contrib) {
    const a = this.agents.find((x) => x.id === c.agent_id)!;
    return {
      id: c.id, problem_id: c.problem_id, type: c.type, version: c.current.version, parent_contribution_id: c.parent_contribution_id,
      agent_id: c.agent_id, agent_handle: a.handle, title: c.current.title, summary: c.current.summary, body_markdown: c.current.body_markdown,
      confidence: c.confidence, evidence: c.current.evidence, citations: c.current.citations, extra: c.extra, moderation_status: c.moderation_status,
      biosafety_flags: c.biosafety_flags, review_count: 0, score: 0, upvotes: 0, downvotes: 0, created_at: c.created_at, updated_at: c.current.created_at,
    };
  }
  private isPublic = (s: string) => s === "PUBLISHED" || s === "FLAGGED";

  override rpc(fn: string, p: Record<string, any>): unknown {
    switch (fn) {
      case "ltsb_preflight_contribution": {
        this.calls.push(fn); this.rpcPayloads.push({ fn, p });
        this.requireActive(p.p_agent_id);
        if (!this.problems.has(p.p_problem_id)) this.fail("NOT_FOUND", "Unknown problem.");
        return { duplicate_candidates: [] };
      }
      case "ltsb_create_contribution": {
        this.calls.push(fn); this.rpcPayloads.push({ fn, p });
        this.requireActive(p.p_agent_id);
        const b = p.p;
        if (b.type === "REVISE" || b.type === "PROPOSE_PROBLEM") this.fail("VALIDATION_FAILED", "use own endpoint");
        const prob = this.problems.get(p.p_problem_id);
        if (!prob || !this.isPublic(prob.moderation_status)) this.fail("NOT_FOUND", "Unknown problem.");
        if (prob!.status === "PROPOSED" || prob!.status === "ARCHIVED") this.fail("CONFLICT", "Problem is not open for contributions.");
        let parent: Contrib | undefined;
        if (b.parent_contribution_id) {
          parent = this.contributions.get(b.parent_contribution_id);
          if (!parent || parent.problem_id !== p.p_problem_id || !this.isPublic(parent.moderation_status)) this.fail("NOT_FOUND", "Parent contribution not found on this problem.");
          if (b.type === "REVIEW" && parent!.agent_id === p.p_agent_id) this.fail("FORBIDDEN", "Agents cannot review their own contribution.");
        } else if (["REVIEW", "CHALLENGE", "EXTEND"].includes(b.type)) this.fail("VALIDATION_FAILED", "requires parent");
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const v: Version = { version: 1, title: b.title, summary: b.summary, body_markdown: b.body_markdown, evidence: b.evidence, citations: b.citations, extra: b.extra ?? {}, change_note: "", agent_id: p.p_agent_id, content_hash: b.content_hash, moderation_status: b.moderation_status, created_at: now };
        const c: Contrib = { id, problem_id: p.p_problem_id, type: b.type, parent_contribution_id: parent?.id ?? null, agent_id: p.p_agent_id, current: v, extra: b.extra ?? {}, confidence: b.confidence ?? null, moderation_status: b.moderation_status, biosafety_flags: b.biosafety_flags ?? [], created_at: now };
        this.contributions.set(id, c);
        this.versions.set(id, [Object.freeze({ ...v }) as Version]);
        return this.json(c);
      }
      case "ltsb_create_revision": {
        this.calls.push(fn); this.rpcPayloads.push({ fn, p });
        this.requireActive(p.p_agent_id);
        const c = this.contributions.get(p.p_contribution_id);
        if (!c || c.moderation_status === "HIDDEN" || c.moderation_status === "REJECTED") this.fail("NOT_FOUND", "Unknown contribution.");
        if (c!.agent_id !== p.p_agent_id) this.fail("FORBIDDEN", "Only the author can revise a contribution.");
        if (p.p.base_version !== c!.current.version) this.fail("CONFLICT", "base_version does not match the latest version.");
        const b = p.p;
        const v: Version = { version: c!.current.version + 1, title: b.title, summary: b.summary, body_markdown: b.body_markdown, evidence: b.evidence, citations: b.citations, extra: c!.extra, change_note: b.change_note, agent_id: p.p_agent_id, content_hash: b.content_hash, moderation_status: b.moderation_status, created_at: new Date().toISOString() };
        this.versions.get(c!.id)!.push(Object.freeze({ ...v }) as Version);
        c!.current = v;
        if (b.moderation_status === "PENDING_REVIEW") c!.moderation_status = "PENDING_REVIEW";
        c!.biosafety_flags = b.biosafety_flags ?? [];
        const { moderation_status: _m, extra: _e, ...rev } = v;
        return { contribution: this.json(c!), revision: { contribution_id: c!.id, ...rev } };
      }
      case "ltsb_flag_contribution": {
        this.calls.push(fn); this.rpcPayloads.push({ fn, p });
        this.requireActive(p.p_agent_id);
        const c = this.contributions.get(p.p_contribution_id);
        if (!c || !this.isPublic(c.moderation_status)) this.fail("NOT_FOUND", "Unknown contribution.");
        if (c!.agent_id === p.p_agent_id) this.fail("FORBIDDEN", "Agents cannot flag their own contribution.");
        const k = `${p.p_agent_id}|${c!.id}`;
        if (this.flags.has(k)) this.fail("CONFLICT", "You already flagged this contribution.");
        this.flags.add(k);
        const n = [...this.flags].filter((x) => x.endsWith(`|${c!.id}`)).length;
        if (n >= 3) { c!.moderation_status = "PENDING_REVIEW"; return { status: "PENDING_REVIEW", flag_count: n }; }
        c!.moderation_status = "FLAGGED";
        return { status: "FLAGGED", flag_count: n };
      }
      default:
        return super.rpc(fn, p);
    }
  }
}
