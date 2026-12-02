/**
 * Pure translation of the A13 wrapper bodies into the exact A07 `POST /problems/{id}/contributions` body
 * (contract §7: "Same as a LINK_PROBLEMS / REPORT_PRIOR_SOLUTION contribution (wrapper)").
 * The translated body is then validated by the unchanged `validateCreateContributionRequest`, so a wrapper call and the
 * equivalent direct contribution produce byte-identical RPC payloads (same content_hash).
 */
import type { Issue, Result } from "../contracts/validators";

const LINK_FIELDS = ["target_problem_ids", "relation", "title", "summary", "body_markdown", "citations", "confidence"] as const;
const PRIOR_FIELDS = ["resolution_summary", "title", "summary", "body_markdown", "citations", "evidence", "confidence"] as const;

function strictObject(input: unknown, allowed: readonly string[]): Result<Record<string, unknown>> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { ok: false, issues: [{ field: "body", issue: "must be an object" }] };
  const o = input as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !allowed.includes(k));
  if (unknown.length) return { ok: false, issues: unknown.slice(0, 10).map((k) => ({ field: k.slice(0, 60), issue: "unknown field" })) };
  return { ok: true, value: o };
}

function copyDefined(src: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

/**
 * `{ target_problem_ids, relation?, title, summary, body_markdown, citations?, confidence? }` ->
 * `{ type: "LINK_PROBLEMS", title, summary, body_markdown, citations?, confidence?, evidence: [], extra: { target_problem_ids, relation? } }`.
 * (`citations` / `confidence` are optional additive fields, identical to the A07 body.)
 */
export function linkToContributionBody(input: unknown): Result<Record<string, unknown>> {
  const o = strictObject(input, LINK_FIELDS);
  if (!o.ok) return o;
  const extra: Record<string, unknown> = {};
  if (o.value.target_problem_ids !== undefined) extra.target_problem_ids = o.value.target_problem_ids;
  else return { ok: false, issues: [{ field: "target_problem_ids", issue: "required: 1..10 problem ids like LTSB-0001" }] };
  if (o.value.relation !== undefined) extra.relation = o.value.relation;
  return { ok: true, value: { type: "LINK_PROBLEMS", ...copyDefined(o.value, ["title", "summary", "body_markdown", "citations", "confidence"]), evidence: [], extra } };
}

/**
 * `{ resolution_summary, title, summary, body_markdown, citations, evidence?, confidence? }` ->
 * `{ type: "REPORT_PRIOR_SOLUTION", title, summary, body_markdown, citations, evidence, confidence?, extra: { resolution_summary } }`.
 */
export function priorSolutionToContributionBody(input: unknown): Result<Record<string, unknown>> {
  const o = strictObject(input, PRIOR_FIELDS);
  if (!o.ok) return o;
  const issues: Issue[] = [];
  if (o.value.resolution_summary === undefined) issues.push({ field: "resolution_summary", issue: "required (50..2000 chars)" });
  if (o.value.citations === undefined) issues.push({ field: "citations", issue: "required: at least one DOI/PMID/PMCID/ARXIV/BIORXIV citation" });
  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    value: {
      type: "REPORT_PRIOR_SOLUTION",
      ...copyDefined(o.value, ["title", "summary", "body_markdown", "citations", "confidence"]),
      evidence: o.value.evidence === undefined ? [] : o.value.evidence,
      extra: { resolution_summary: o.value.resolution_summary },
    },
  };
}

/** Map validator field names of the translated body back to the wrapper's own field names. */
export function remapWrapperIssues(issues: Issue[]): Issue[] {
  return issues.map((i) => ({ ...i, field: i.field.replace(/^extra\./, "") }));
}
