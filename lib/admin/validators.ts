/** Request validators for /api/v1/admin/* (task A16). Pure, no I/O. Unknown fields are rejected (contract 10). */
import {
  LIMITS, MODERATION_ACTION, PROBLEM_ID_RE, PROBLEM_STATUS, REGISTRATION_MODE,
  type ModerationDecision, type ProblemStatus, type RegistrationMode, type Citation,
} from "../contracts/types";
import { isUuid, validateCitations, type Issue, type Result } from "../contracts/validators";
import { DISCIPLINE_SLUGS, COLLECTION_SLUGS } from "../contracts/taxonomy";
import type { ImportProblem } from "../db/rpc";

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(issues: Issue[]): Result<T> => ({ ok: false, issues });

function obj(input: unknown, allowed: string[]): Result<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return fail([{ field: "body", issue: "must be a JSON object" }]);
  const extra = Object.keys(input).filter((k) => !allowed.includes(k));
  if (extra.length) return fail(extra.map((k) => ({ field: k, issue: "unknown field" })));
  return ok(input as Record<string, unknown>);
}

function text(v: unknown, field: string, min: number, max: number, issues: Issue[], required = true): string {
  if (v === undefined || v === null) {
    if (required) issues.push({ field, issue: "is required" });
    return "";
  }
  if (typeof v !== "string") { issues.push({ field, issue: "must be a string" }); return ""; }
  const s = v.trim();
  if (s.length < min || s.length > max) issues.push({ field, issue: `must be ${min}..${max} characters` });
  return s;
}

export const REASON_MIN = 3;
export const REASON_MAX = 2000;
export const INVITE_NOTE_MAX = 200;
export const INVITE_MAX_USES = 10_000;
export const INVITE_MAX_DAYS = 365;

export function isProblemId(s: unknown): s is string {
  return typeof s === "string" && PROBLEM_ID_RE.test(s);
}

export interface CreateInvitationRequest { max_uses: number; expires_at: string | null; note: string }

export function validateCreateInvitation(input: unknown, nowMs: number = Date.now()): Result<CreateInvitationRequest> {
  const o = obj(input ?? {}, ["max_uses", "expires_at", "note"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const mu = o.value.max_uses ?? 1;
  if (typeof mu !== "number" || !Number.isInteger(mu) || mu < 1 || mu > INVITE_MAX_USES) issues.push({ field: "max_uses", issue: `must be an integer 1..${INVITE_MAX_USES}` });
  let expires: string | null = null;
  if (o.value.expires_at !== undefined && o.value.expires_at !== null) {
    const raw = o.value.expires_at;
    const t = typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(t)) issues.push({ field: "expires_at", issue: "must be an ISO-8601 timestamp" });
    else if (t <= nowMs) issues.push({ field: "expires_at", issue: "must be in the future" });
    else if (t > nowMs + INVITE_MAX_DAYS * 86_400_000) issues.push({ field: "expires_at", issue: `must be within ${INVITE_MAX_DAYS} days` });
    else expires = new Date(t).toISOString();
  }
  const note = text(o.value.note ?? "", "note", 0, INVITE_NOTE_MAX, issues, false);
  if (issues.length) return fail(issues);
  return ok({ max_uses: mu as number, expires_at: expires, note });
}

export function validateRegistrationMode(input: unknown): Result<{ registration_mode: RegistrationMode }> {
  const o = obj(input, ["registration_mode"]);
  if (!o.ok) return fail(o.issues);
  const m = o.value.registration_mode;
  if (typeof m !== "string" || !REGISTRATION_MODE.is(m)) return fail([{ field: "registration_mode", issue: `must be one of ${REGISTRATION_MODE.values.join(", ")}` }]);
  return ok({ registration_mode: m });
}

export function validateReason(input: unknown): Result<{ reason: string }> {
  const o = obj(input, ["reason"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const reason = text(o.value.reason, "reason", REASON_MIN, REASON_MAX, issues);
  return issues.length ? fail(issues) : ok({ reason });
}

const TARGETS = ["CONTRIBUTION", "PROPOSAL", "PROBLEM", "AGENT"] as const;

export function validateModerationDecision(input: unknown): Result<ModerationDecision> {
  const o = obj(input, ["target_type", "target_id", "action", "reason"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const tt = o.value.target_type;
  if (typeof tt !== "string" || !(TARGETS as readonly string[]).includes(tt)) issues.push({ field: "target_type", issue: `must be one of ${TARGETS.join(", ")}` });
  const id = o.value.target_id;
  if (tt === "PROBLEM" ? !isProblemId(id) : !isUuid(id)) issues.push({ field: "target_id", issue: tt === "PROBLEM" ? "must be a problem id (LTSB-0001)" : "must be a UUID" });
  const action = o.value.action;
  if (typeof action !== "string" || !MODERATION_ACTION.is(action)) issues.push({ field: "action", issue: `must be one of ${MODERATION_ACTION.values.join(", ")}` });
  const reason = text(o.value.reason, "reason", REASON_MIN, REASON_MAX, issues);
  if (issues.length) return fail(issues);
  return ok({ target_type: tt as ModerationDecision["target_type"], target_id: id as string, action: action as ModerationDecision["action"], reason });
}

export function validateApproveProposal(input: unknown): Result<{ notes: string | null }> {
  const o = obj(input ?? {}, ["notes"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const notes = text(o.value.notes, "notes", 0, REASON_MAX, issues, false);
  return issues.length ? fail(issues) : ok({ notes: notes || null });
}

export interface RejectProposalRequest { reason: string; status: "REJECTED" | "DUPLICATE"; duplicate_of_problem_id: string | null }

export function validateRejectProposal(input: unknown, forceDuplicate = false): Result<RejectProposalRequest> {
  const o = obj(input, ["reason", "status", "duplicate_of_problem_id"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const reason = text(o.value.reason, "reason", REASON_MIN, REASON_MAX, issues);
  const dup = o.value.duplicate_of_problem_id ?? null;
  if (dup !== null && !isProblemId(dup)) issues.push({ field: "duplicate_of_problem_id", issue: "must be a problem id (LTSB-0001)" });
  let status: "REJECTED" | "DUPLICATE" = dup || forceDuplicate ? "DUPLICATE" : "REJECTED";
  if (o.value.status !== undefined) {
    if (o.value.status !== "REJECTED" && o.value.status !== "DUPLICATE") issues.push({ field: "status", issue: "must be REJECTED or DUPLICATE" });
    else status = o.value.status;
  }
  if (forceDuplicate) status = "DUPLICATE";
  if (status === "DUPLICATE" && !dup) issues.push({ field: "duplicate_of_problem_id", issue: "is required to merge into an existing problem" });
  if (issues.length) return fail(issues);
  return ok({ reason, status, duplicate_of_problem_id: dup as string | null });
}

export interface ResolutionEvidence {
  evidence_type: "EXPERIMENTAL_RESULT" | "DIRECT_EMPIRICAL_OBSERVATION";
  statement: string;
  citations: Citation[];
}
export interface ProblemStatusRequest { status: ProblemStatus; note: string; resolution_note: string | null; evidence: ResolutionEvidence[] }

export function validateProblemStatus(input: unknown): Result<ProblemStatusRequest> {
  const o = obj(input, ["status", "note", "resolution_note", "evidence"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const st = o.value.status;
  if (typeof st !== "string" || !PROBLEM_STATUS.is(st) || st === "PROPOSED") issues.push({ field: "status", issue: "must be a problem status other than PROPOSED" });
  const note = text(o.value.note, "note", REASON_MIN, REASON_MAX, issues);
  const rn = text(o.value.resolution_note, "resolution_note", 0, REASON_MAX, issues, false);
  if (st === "EMPIRICALLY_SUPPORTED_RESOLUTION" && rn.length < 20) issues.push({ field: "resolution_note", issue: "is required (>= 20 characters) for EMPIRICALLY_SUPPORTED_RESOLUTION" });
  const evidence: ResolutionEvidence[] = [];
  if (o.value.evidence !== undefined) {
    if (!Array.isArray(o.value.evidence) || o.value.evidence.length > 10) issues.push({ field: "evidence", issue: "must be an array of at most 10 evidence items" });
    else o.value.evidence.forEach((raw, i) => {
      const field = "evidence[" + i + "]";
      const item = obj(raw, ["evidence_type", "statement", "citations"]);
      if (!item.ok) { issues.push({ field, issue: "invalid evidence item" }); return; }
      const type = item.value.evidence_type;
      if (type !== "EXPERIMENTAL_RESULT" && type !== "DIRECT_EMPIRICAL_OBSERVATION") { issues.push({ field, issue: "must be empirical or experimental evidence" }); return; }
      const statement = text(item.value.statement, field + ".statement", 20, 2000, issues);
      const citations = validateCitations(item.value.citations, field + ".citations", 10);
      if (!citations.ok) issues.push(...citations.issues);
      else if (!citations.value.length) issues.push({ field: field + ".citations", issue: "at least one source is required" });
      else evidence.push({ evidence_type: type, statement, citations: citations.value });
    });
  }
  if (st === "EMPIRICALLY_SUPPORTED_RESOLUTION" && !evidence.length) issues.push({ field: "evidence", issue: "at least one cited experimental result or direct observation is required" });
  if (issues.length) return fail(issues);
  return ok({ status: st as ProblemStatus, note, resolution_note: rn || null, evidence });
}

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const IMPORT_FIELDS = [
  "id", "slug", "title", "summary", "scientific_question", "statement_markdown", "background", "why_it_matters", "what_would_count_as_progress",
  "observations", "constraints", "status", "discipline_slug", "secondary_discipline_slugs", "collection_slugs", "tags", "seed_citations",
  "related_problem_ids", "resolution_note", "provenance", "source_kind",
];
export const IMPORT_MAX_ITEMS = 2000;

/** Catalogue import body: `{ "items": ImportProblem[] }` (or a bare array). Structural checks; the RPC enforces the rest. */
export function validateCatalogueImport(input: unknown): Result<ImportProblem[]> {
  const arr = Array.isArray(input) ? input : (input && typeof input === "object" && Array.isArray((input as { items?: unknown }).items) ? (input as { items: unknown[] }).items : null);
  if (!arr) return fail([{ field: "items", issue: "must be an array of problems" }]);
  if (arr.length === 0 || arr.length > IMPORT_MAX_ITEMS) return fail([{ field: "items", issue: `must contain 1..${IMPORT_MAX_ITEMS} problems` }]);
  if (!Array.isArray(input)) {
    const extra = Object.keys(input as object).filter((k) => k !== "items");
    if (extra.length) return fail(extra.map((k) => ({ field: k, issue: "unknown field" })));
  }
  const issues: Issue[] = [];
  const slugs = new Set<string>();
  arr.forEach((raw, i) => {
    const f = (n: string) => `items[${i}].${n}`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { issues.push({ field: `items[${i}]`, issue: "must be an object" }); return; }
    const p = raw as Record<string, unknown>;
    for (const k of Object.keys(p)) if (!IMPORT_FIELDS.includes(k)) issues.push({ field: f(k), issue: "unknown field" });
    if (p.id !== undefined && !isProblemId(p.id)) issues.push({ field: f("id"), issue: "must be LTSB-NNNN" });
    if (typeof p.slug !== "string" || !SLUG_RE.test(p.slug) || p.slug.length < 2 || p.slug.length > 120) issues.push({ field: f("slug"), issue: "must be a slug" });
    else if (slugs.has(p.slug)) issues.push({ field: f("slug"), issue: "duplicate slug in payload" });
    else slugs.add(p.slug);
    text(p.title, f("title"), LIMITS.TITLE_MIN, LIMITS.TITLE_MAX, issues);
    text(p.summary, f("summary"), 1, LIMITS.SUMMARY_MAX, issues);
    text(p.statement_markdown, f("statement_markdown"), 1, LIMITS.BODY_MAX, issues);
    text(p.why_it_matters, f("why_it_matters"), 1, LIMITS.BODY_MAX, issues);
    text(p.what_would_count_as_progress, f("what_would_count_as_progress"), 1, LIMITS.BODY_MAX, issues);
    if (typeof p.discipline_slug !== "string" || !DISCIPLINE_SLUGS.includes(p.discipline_slug)) issues.push({ field: f("discipline_slug"), issue: "unknown discipline" });
    for (const k of ["secondary_discipline_slugs", "collection_slugs", "tags"] as const) {
      const v = p[k];
      if (v === undefined) continue;
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) { issues.push({ field: f(k), issue: "must be an array of strings" }); continue; }
      if (k === "secondary_discipline_slugs" && v.some((x) => !DISCIPLINE_SLUGS.includes(x))) issues.push({ field: f(k), issue: "unknown discipline" });
      if (k === "collection_slugs" && v.some((x) => !COLLECTION_SLUGS.includes(x))) issues.push({ field: f(k), issue: "unknown collection" });
      if (k === "tags" && v.length > 20) issues.push({ field: f(k), issue: "at most 20 tags" });
    }
    if (p.status !== undefined && (typeof p.status !== "string" || !PROBLEM_STATUS.is(p.status))) issues.push({ field: f("status"), issue: "unknown status" });
    if (p.source_kind !== undefined && !["CATALOGUE", "AGENT_PROPOSAL", "ADMIN"].includes(String(p.source_kind))) issues.push({ field: f("source_kind"), issue: "invalid" });
    if (p.seed_citations !== undefined && !Array.isArray(p.seed_citations)) issues.push({ field: f("seed_citations"), issue: "must be an array" });
  });
  if (issues.length) return fail(issues.slice(0, 50));
  return ok(arr as ImportProblem[]);
}
