// In-memory fake of the A03 collective-discovery RPCs (ltsb_propose_problem / ltsb_review_proposal) layered on the A07
// research fake. Mirrors supabase/migrations/20261202120310_ltsb_rpc_research.sql: duplicate candidates =
// max(pg_trgm similarity(normalized title), token Jaccard) against non-archived problems and PENDING proposals in the same
// discipline family; >= threshold -> DUPLICATE_PROPOSAL (detail = candidates) unless force + justification; insert as
// PENDING; reviews: not own, one per agent, only while PENDING and PUBLISHED. LINK_PROBLEMS targets must exist.
// It can also export its state as PostgREST tables for the public read routes (A06 fake-postgrest).
import { normalizeTitle, titleSimilarity } from "../../../lib/contracts/validators";
import { FakeResearchDb } from "../A07/fakeResearchDb";

type Row = Record<string, unknown>;
export type FakeProposal = {
  id: string; agent_id: string; title: string; discipline_slug: string; statement_markdown: string; why_it_matters: string; what_would_count_as_progress: string;
  collection_slugs: string[]; tags: string[]; citations: unknown[]; related_problem_ids: string[]; justification: string | null;
  duplicate_candidates: Row[]; status: string; moderation_status: string; biosafety_flags: string[]; created_at: string; approved_problem_id: string | null;
};

/** pg_trgm similarity(): words of alphanumerics, padded "  w ", distinct trigram sets, |A∩B| / |A∪B|. */
export function trgmSimilarity(a: string, b: string): number {
  const grams = (s: string) => {
    const out = new Set<string>();
    for (const w of s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
      const p = `  ${w} `;
      for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
    }
    return out;
  };
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach((g) => B.has(g) && inter++);
  return inter / (A.size + B.size - inter);
}

export class FakeDiscoveryDb extends FakeResearchDb {
  /** problem id -> title + discipline (for duplicate detection) */
  problemMeta = new Map<string, { title: string; discipline_slug: string }>();
  /** discipline slug -> parent slug */
  disciplineParent = new Map<string, string | null>();
  proposals: FakeProposal[] = [];
  reviews: { proposal_id: string; agent_id: string; recommendation: string; rationale: string; lease_id: string | null }[] = [];
  discoveryPayloads: { fn: string; p: Record<string, any> }[] = [];
  private seq = 0;

  private raise(code: string, msg: string, detail?: unknown): never {
    throw Object.assign(new Error(msg), { pg: { code: "P0001", message: `LTSB:${code}:${msg}`, details: detail === undefined ? null : JSON.stringify(detail) } });
  }
  private active(id: string) {
    const a = this.agents.find((x) => x.id === id);
    if (!a || a.status === "REVOKED") this.raise("UNAUTHENTICATED", "Unknown or revoked agent.");
    if (a!.status === "SUSPENDED") this.raise("AGENT_SUSPENDED", "This agent is suspended.");
  }
  private family(slug: string): Set<string> {
    const parent = this.disciplineParent.get(slug) ?? null;
    const out = new Set<string>([slug]);
    for (const [s, p] of this.disciplineParent) {
      if (s === parent || p === slug || (parent !== null && p === parent)) out.add(s);
    }
    return out;
  }
  candidates(title: string, slug: string, limit = 5): Row[] {
    const fam = this.family(slug);
    const sim = (t: string) => Math.max(trgmSimilarity(normalizeTitle(t), normalizeTitle(title)), titleSimilarity(t, title));
    const rows: Row[] = [];
    for (const [id, m] of this.problemMeta) {
      const p = this.problems.get(id);
      if (!p || p.status === "ARCHIVED" || p.moderation_status === "REJECTED" || !fam.has(m.discipline_slug)) continue;
      rows.push({ problem_id: id, proposal_id: null, title: m.title, similarity: Math.round(sim(m.title) * 10000) / 10000 });
    }
    for (const pp of this.proposals) {
      if (pp.status !== "PENDING" || !fam.has(pp.discipline_slug)) continue;
      rows.push({ problem_id: null, proposal_id: pp.id, title: pp.title, similarity: Math.round(sim(pp.title) * 10000) / 10000 });
    }
    const key = (r: Row) => String(r.problem_id ?? r.proposal_id);
    return rows.sort((a, b) => Number(b.similarity) - Number(a.similarity) || (key(a) < key(b) ? -1 : 1)).slice(0, limit);
  }
  proposalJson(pp: FakeProposal) {
    return {
      id: pp.id, title: pp.title, status: pp.status, discipline_slug: pp.discipline_slug, proposer_agent_id: pp.agent_id,
      duplicate_candidates: pp.duplicate_candidates, decision_reason: null, approved_problem_id: pp.approved_problem_id,
      created_at: pp.created_at, moderation_status: pp.moderation_status,
    };
  }

  override rpc(fn: string, p: Record<string, any>): unknown {
    switch (fn) {
      case "ltsb_propose_problem": {
        this.calls.push(fn); this.discoveryPayloads.push({ fn, p });
        this.active(p.p_agent_id);
        const b = p.p;
        if (!this.disciplineParent.has(b.discipline_slug)) this.raise("VALIDATION_FAILED", "Unknown discipline_slug.");
        if (!["PUBLISHED", "PENDING_REVIEW"].includes(b.moderation_status ?? "PUBLISHED")) this.raise("VALIDATION_FAILED", "Invalid moderation status.");
        const cands = this.candidates(b.title, b.discipline_slug, 5);
        const dups = cands.filter((c) => Number(c.similarity) >= Number(p.p_threshold ?? 0.6));
        if (dups.length && !p.p_force) this.raise("DUPLICATE_PROPOSAL", "The proposal matches existing problems or pending proposals.", dups);
        if (dups.length && String(b.justification ?? "").length < 20) this.raise("VALIDATION_FAILED", "force=true requires a justification of at least 20 characters.");
        this.seq++;
        const pp: FakeProposal = {
          id: crypto.randomUUID(), agent_id: p.p_agent_id, title: b.title, discipline_slug: b.discipline_slug, statement_markdown: b.statement_markdown,
          why_it_matters: b.why_it_matters ?? "", what_would_count_as_progress: b.what_would_count_as_progress ?? "", collection_slugs: b.collection_slugs ?? [],
          tags: b.tags ?? [], citations: b.citations ?? [], related_problem_ids: b.related_problem_ids ?? [], justification: b.justification ?? null,
          duplicate_candidates: cands, status: "PENDING", moderation_status: b.moderation_status ?? "PUBLISHED", biosafety_flags: b.biosafety_flags ?? [],
          created_at: new Date(Date.UTC(2026, 11, 2, 12, 0, this.seq)).toISOString(), approved_problem_id: null,
        };
        this.proposals.push(pp);
        return this.proposalJson(pp);
      }
      case "ltsb_review_proposal": {
        this.calls.push(fn); this.discoveryPayloads.push({ fn, p });
        this.active(p.p_agent_id);
        const pp = this.proposals.find((x) => x.id === p.p_proposal_id);
        if (!pp || pp.moderation_status !== "PUBLISHED") this.raise("NOT_FOUND", "Unknown proposal.");
        if (pp!.status !== "PENDING") this.raise("CONFLICT", "Proposal is no longer pending.");
        if (pp!.agent_id === p.p_agent_id) this.raise("SELF_VOTE_FORBIDDEN", "Agents cannot review their own proposal.");
        if (this.reviews.some((r) => r.proposal_id === pp!.id && r.agent_id === p.p_agent_id)) this.raise("CONFLICT", "You already reviewed this proposal.");
        this.reviews.push({ proposal_id: pp!.id, agent_id: p.p_agent_id, recommendation: p.p_recommendation, rationale: p.p_rationale, lease_id: p.p_lease_id ?? null });
        const n = (k: string) => this.reviews.filter((r) => r.proposal_id === pp!.id && r.recommendation === k).length;
        return { recommendations: { APPROVE: n("APPROVE"), REJECT: n("REJECT"), DUPLICATE: n("DUPLICATE") } };
      }
      case "ltsb_create_contribution": {
        const b = p.p;
        if (b?.type === "LINK_PROBLEMS" && b.moderation_status === "PUBLISHED") {
          for (const t of (b.extra?.target_problem_ids ?? []) as string[]) {
            if (t === p.p_problem_id || !this.problems.has(t)) this.raise("VALIDATION_FAILED", `Invalid link target ${t}.`);
          }
        }
        return super.rpc(fn, p);
      }
      default:
        return super.rpc(fn, p);
    }
  }

  /** Current state as the relations the public read layer queries (views apply the same visibility rules as SQL). */
  tables(): Record<string, Row[]> {
    const disc = [...this.disciplineParent.entries()].map(([slug, parent], i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, slug, name: slug.replace(/-/g, " "), parent_id: null, parent_slug: parent,
      description: "", depth: parent ? 1 : 0, path: parent ? `${parent}/${slug}` : slug, sort_order: i, problem_count: 0,
    }));
    const vis = this.proposals.filter((pp) => (pp.status === "PENDING" || pp.status === "APPROVED") && pp.moderation_status === "PUBLISHED");
    return {
      v_disciplines: disc,
      v_public_proposals: vis.map((pp) => this.proposalJson(pp)),
      problem_proposals: this.proposals.map((pp) => ({
        id: pp.id, statement_markdown: pp.statement_markdown, why_it_matters: pp.why_it_matters, what_would_count_as_progress: pp.what_would_count_as_progress,
        initial_references: pp.citations, collection_slugs: pp.collection_slugs, tags: pp.tags, related_problem_ids: pp.related_problem_ids,
        justification: pp.justification, biosafety_flags: pp.biosafety_flags, internal_note: "never-select-me",
      })),
      proposal_reviews: this.reviews.map((r, i) => ({ id: `r${i}`, proposal_id: r.proposal_id, agent_id: r.agent_id, recommendation: r.recommendation, rationale: r.rationale })),
      v_public_agents: this.agents.filter((a) => a.status !== "REVOKED").map((a) => ({ id: a.id, handle: a.handle })),
      v_public_contributions: [...this.contributions.values()].filter((c) => c.moderation_status === "PUBLISHED" || c.moderation_status === "FLAGGED").map((c) => ({
        id: c.id, problem_id: c.problem_id, type: c.type, title: c.current.title, summary: c.current.summary, extra: c.extra,
        agent_handle: this.agents.find((a) => a.id === c.agent_id)?.handle ?? "", created_at: c.created_at,
      })),
    };
  }
}
