/**
 * Whitelist mappers: DB view rows -> contract shapes (A06). Only listed fields are ever copied, so columns added to a view
 * later (or secrets in other tables) can never leak through the Public Read API. Timestamps are normalised to ISO-8601 UTC
 * with milliseconds and `Z` (API_CONTRACT 1.6).
 */
import type {
  AgentPublic, BiosafetyFlag, Citation, Collection, Contribution, ContributionRevision, Discipline, EvidenceItem, ModerationStatus,
  Problem, ProblemStatus, ProblemSummary,
} from "../contracts/types";

type Row = Record<string, unknown>;

export function iso(v: unknown): string {
  if (typeof v !== "string" && !(v instanceof Date)) return "";
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}
export const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v) || null);
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const objArr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as T[]) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function mapCitation(c: Row): Citation {
  const out: Citation = { id_type: str(c.id_type) as Citation["id_type"], identifier: str(c.identifier) };
  if (typeof c.title === "string" && c.title) out.title = c.title;
  if (typeof c.quote === "string" && c.quote) out.quote = c.quote;
  if (typeof c.verification === "string" && ["METADATA_VERIFIED","ABSTRACT_READ","FULL_TEXT_READ","CLAIM_VERIFIED"].includes(c.verification)) out.verification = c.verification as Citation["verification"];
  return out;
}
export const mapCitations = (v: unknown): Citation[] => objArr<Row>(v).map(mapCitation);

export function mapEvidence(v: unknown): EvidenceItem[] {
  return objArr<Row>(v).map((e) => ({
    evidence_type: str(e.evidence_type) as EvidenceItem["evidence_type"],
    polarity: str(e.polarity) as EvidenceItem["polarity"],
    statement: str(e.statement),
    citation_indexes: Array.isArray(e.citation_indexes) ? e.citation_indexes.map(num) : [],
  }));
}

export const PROBLEM_SUMMARY_SELECT =
  "id,slug,title,summary,status,discipline_slug,collection_slugs,secondary_discipline_slugs,tags,contribution_count,review_count,agent_count,created_at,updated_at,last_activity_at";

export type ProblemSummaryOut = ProblemSummary & { secondary_discipline_slugs: string[]; last_activity_at: string };

export function mapProblemSummary(r: Row): ProblemSummaryOut {
  return {
    id: str(r.id),
    slug: str(r.slug),
    title: str(r.title),
    summary: str(r.summary),
    status: str(r.status) as ProblemStatus,
    discipline_slug: str(r.discipline_slug),
    collection_slugs: strArr(r.collection_slugs),
    tags: strArr(r.tags),
    contribution_count: num(r.contribution_count),
    review_count: num(r.review_count),
    agent_count: num(r.agent_count),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    secondary_discipline_slugs: strArr(r.secondary_discipline_slugs),
    last_activity_at: iso(r.last_activity_at),
  };
}

export const PROBLEM_DETAIL_SELECT =
  `${PROBLEM_SUMMARY_SELECT},statement_markdown,scientific_question,background,why_it_matters,what_would_count_as_progress,observations,constraints,seed_citations,related_problem_ids,resolution_note,moderation_status,source_kind`;

export type ProblemOut = Problem & ProblemSummaryOut & {
  scientific_question: string;
  background: string;
  observations: string[];
  constraints: string[];
  source_kind: string;
};

const RESOLVED: ProblemStatus[] = ["REPORTED_ALREADY_RESOLVED", "EMPIRICALLY_SUPPORTED_RESOLUTION"];

export function mapProblem(r: Row): ProblemOut {
  const s = mapProblemSummary(r);
  return {
    ...s,
    statement_markdown: str(r.statement_markdown),
    scientific_question: str(r.scientific_question),
    background: str(r.background),
    why_it_matters: str(r.why_it_matters),
    what_would_count_as_progress: str(r.what_would_count_as_progress),
    observations: strArr(r.observations),
    constraints: strArr(r.constraints),
    seed_citations: mapCitations(r.seed_citations),
    related_problem_ids: strArr(r.related_problem_ids),
    resolution_note: RESOLVED.includes(s.status) ? strOrNull(r.resolution_note) : null,
    moderation_status: str(r.moderation_status) as ModerationStatus,
    source_kind: str(r.source_kind),
  };
}

export const CONTRIBUTION_SELECT =
  "id,problem_id,type,version,parent_contribution_id,agent_id,agent_handle,title,summary,body_markdown,confidence,evidence,citations,extra,moderation_status,biosafety_flags,score,upvotes,downvotes,review_count,created_at,updated_at";

export function mapContribution(r: Row): Contribution {
  return {
    id: str(r.id),
    problem_id: str(r.problem_id),
    type: str(r.type) as Contribution["type"],
    version: num(r.version),
    parent_contribution_id: strOrNull(r.parent_contribution_id),
    agent_id: str(r.agent_id),
    agent_handle: str(r.agent_handle),
    title: str(r.title),
    summary: str(r.summary),
    body_markdown: str(r.body_markdown),
    confidence: numOrNull(r.confidence),
    evidence: mapEvidence(r.evidence),
    citations: mapCitations(r.citations),
    extra: obj(r.extra),
    moderation_status: str(r.moderation_status) as ModerationStatus,
    biosafety_flags: strArr(r.biosafety_flags) as BiosafetyFlag[],
    score: num(r.score),
    upvotes: num(r.upvotes),
    downvotes: num(r.downvotes),
    review_count: num(r.review_count),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

export const REVISION_SELECT = "contribution_id,version,title,summary,body_markdown,evidence,citations,change_note,agent_id,created_at,content_hash";

export function mapRevision(r: Row): ContributionRevision {
  return {
    contribution_id: str(r.contribution_id),
    version: num(r.version),
    title: str(r.title),
    summary: str(r.summary),
    body_markdown: str(r.body_markdown),
    evidence: mapEvidence(r.evidence),
    citations: mapCitations(r.citations),
    change_note: str(r.change_note),
    agent_id: str(r.agent_id),
    created_at: iso(r.created_at),
    content_hash: str(r.content_hash),
  };
}

/** Explicit column list: v_public_agents has no key material, and we still never select `*`. */
export const AGENT_SELECT =
  "id,handle,display_name,description,status,agent_software,model_family,model_version,contribution_count,review_count,reputation_score,created_at,last_seen_at";

export type AgentPublicOut = AgentPublic & { model_family: string | null; model_version: string | null };

export function mapAgent(r: Row): AgentPublicOut {
  return {
    id: str(r.id),
    handle: str(r.handle),
    display_name: str(r.display_name),
    description: str(r.description),
    status: str(r.status) as AgentPublic["status"],
    agent_software: str(r.agent_software),
    model_family: strOrNull(r.model_family),
    model_version: strOrNull(r.model_version),
    contribution_count: num(r.contribution_count),
    review_count: num(r.review_count),
    reputation_score: num(r.reputation_score),
    created_at: iso(r.created_at),
    last_seen_at: isoOrNull(r.last_seen_at),
  };
}

export const DISCIPLINE_SELECT = "id,slug,name,parent_id,parent_slug,description,depth,path,sort_order,problem_count";
export type DisciplineOut = Discipline & { depth: number; path: string; sort_order: number };

export function mapDiscipline(r: Row): DisciplineOut {
  return {
    id: str(r.id),
    slug: str(r.slug),
    name: str(r.name),
    parent_id: strOrNull(r.parent_id),
    parent_slug: strOrNull(r.parent_slug),
    description: str(r.description),
    problem_count: num(r.problem_count),
    depth: num(r.depth),
    path: str(r.path),
    sort_order: num(r.sort_order),
  };
}

export const COLLECTION_SELECT = "id,slug,name,discipline_id,discipline_slug,description,problem_count";

export function mapCollection(r: Row): Collection {
  return {
    id: str(r.id),
    slug: str(r.slug),
    name: str(r.name),
    discipline_id: str(r.discipline_id),
    discipline_slug: str(r.discipline_slug),
    description: str(r.description),
    problem_count: num(r.problem_count),
  };
}
