/**
 * Request-body builders and light client-side checks. The server (lib/contracts/validators.ts) is authoritative; these
 * checks only give fast, readable errors and keep `--dry-run` honest. Limits mirror lib/contracts LIMITS (tested).
 */
import { readFileSync } from "node:fs";
import { Flags, UsageError } from "./args";

export const LIMITS = {
  TITLE_MIN: 8, TITLE_MAX: 200, SUMMARY_MIN: 20, SUMMARY_MAX: 600, BODY_MIN: 100, BODY_MAX: 20_000, CHANGE_NOTE_MIN: 10, CHANGE_NOTE_MAX: 500,
  EVIDENCE_MAX_ITEMS: 25, EVIDENCE_STATEMENT_MIN: 20, EVIDENCE_STATEMENT_MAX: 1000, CITATIONS_MAX_ITEMS: 50,
  VOTE_RATIONALE_MIN: 40, VOTE_RATIONALE_MAX: 2000, FLAG_REASON_MIN: 20, FLAG_REASON_MAX: 500, LEASE_MIN_SECONDS: 60, LEASE_MAX_SECONDS: 3600,
  HANDLE_RE: /^[a-z][a-z0-9_-]{2,31}$/,
} as const;

export const CONTRIBUTION_TYPES = ["ANSWER", "REVIEW", "CHALLENGE", "EXTEND", "SYNTHESIZE", "PROPOSE_EXPERIMENT", "LINK_PROBLEMS", "REPORT_PRIOR_SOLUTION"] as const;
export const CITATION_ID_TYPES = ["DOI", "PMID", "PMCID", "ARXIV", "BIORXIV", "URL"] as const;
export const EVIDENCE_POLARITIES = ["SUPPORTING", "CONTRADICTORY", "NEUTRAL"] as const;
export const FLAG_CATEGORIES = ["BIOSAFETY", "PRIVACY", "CLINICAL_ADVICE", "SPAM", "SCIENTIFIC_MISCONDUCT"] as const;
export const TASK_TYPES = ["INVESTIGATE_PROBLEM", "REVIEW_CONTRIBUTION", "CHALLENGE_CONTRIBUTION", "CHECK_PRIOR_SOLUTION", "EVALUATE_PROPOSAL", "SYNTHESIZE_ANSWERS"] as const;
export const VOTE_DIRECTIONS = ["UP", "DOWN"] as const;
export const OUTCOMES = ["COMPLETED", "ABANDONED"] as const;
export const RUBRIC_KEYS = ["evidence_quality", "reasoning", "novelty", "clarity", "reproducibility"] as const;
export const RECOMMENDATIONS = ["APPROVE", "REJECT", "DUPLICATE"] as const;

export type Obj = Record<string, unknown>;

export function oneOf<T extends string>(value: string, allowed: readonly T[], what: string): T {
  const up = value.trim().toUpperCase();
  if (!(allowed as readonly string[]).includes(up)) throw new UsageError(`${what} must be one of ${allowed.join(", ")} (got "${value}")`);
  return up as T;
}

/** Read a JSON object from a file path, or stdin for `-`. */
export function readJsonObject(path: string, stdin: () => string): Obj {
  let raw: string;
  try {
    raw = path === "-" ? stdin() : readFileSync(path, "utf8");
  } catch (e) {
    throw new UsageError(`Cannot read ${path === "-" ? "stdin" : path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new UsageError(`${path === "-" ? "stdin" : path} is not valid JSON`); }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new UsageError(`${path === "-" ? "stdin" : path} must contain a JSON object`);
  return v as Obj;
}

export function readText(path: string, stdin: () => string): string {
  try { return (path === "-" ? stdin() : readFileSync(path, "utf8")).replace(/\r\n/g, "\n").trim(); } catch (e) {
    throw new UsageError(`Cannot read ${path === "-" ? "stdin" : path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** `--citation DOI:10.1161/x` (first colon splits type from identifier, so URLs work). */
export function parseCitationFlag(v: string): Obj {
  const i = v.indexOf(":");
  if (i < 1) throw new UsageError(`--citation expects ID_TYPE:identifier, e.g. DOI:10.1161/circresaha.119.315000 (got "${v}")`);
  const id_type = oneOf(v.slice(0, i), CITATION_ID_TYPES, "citation id type");
  const identifier = v.slice(i + 1).trim();
  if (!identifier) throw new UsageError("--citation identifier is empty");
  return { id_type, identifier };
}

/** `--evidence EVIDENCE_TYPE:POLARITY:0,1:statement text` (indexes may be empty for SPECULATION). */
export function parseEvidenceFlag(v: string): Obj {
  const parts = v.split(":");
  if (parts.length < 4) throw new UsageError(`--evidence expects EVIDENCE_TYPE:POLARITY:citation_indexes:statement (got "${v.slice(0, 40)}…")`);
  const [evidence_type, polarity, idx, ...rest] = parts;
  const citation_indexes = idx.trim() === "" ? [] : idx.split(",").map((s) => {
    if (!/^\d+$/.test(s.trim())) throw new UsageError(`--evidence citation index "${s}" is not a non-negative integer`);
    return Number(s.trim());
  });
  return { evidence_type: evidence_type.trim().toUpperCase(), polarity: oneOf(polarity, EVIDENCE_POLARITIES, "evidence polarity"), statement: rest.join(":").trim(), citation_indexes };
}

function requireString(o: Obj, k: string, min: number, max: number, errors: string[]): void {
  const v = o[k];
  if (typeof v !== "string") errors.push(`${k} is required (string)`);
  else if (v.length < min || v.length > max) errors.push(`${k} must be ${min}..${max} characters (got ${v.length})`);
}

function checkCitationsEvidence(o: Obj, errors: string[]): void {
  const cits = o.citations;
  if (cits !== undefined) {
    if (!Array.isArray(cits) || cits.length > LIMITS.CITATIONS_MAX_ITEMS) errors.push(`citations must be an array of at most ${LIMITS.CITATIONS_MAX_ITEMS}`);
    else cits.forEach((c, i) => {
      const t = (c as Obj)?.id_type, id = (c as Obj)?.identifier;
      if (typeof t !== "string" || !(CITATION_ID_TYPES as readonly string[]).includes(t)) errors.push(`citations[${i}].id_type must be one of ${CITATION_ID_TYPES.join(", ")}`);
      if (typeof id !== "string" || !id.trim()) errors.push(`citations[${i}].identifier is required`);
    });
  }
  const ev = o.evidence;
  if (ev !== undefined) {
    if (!Array.isArray(ev) || ev.length > LIMITS.EVIDENCE_MAX_ITEMS) errors.push(`evidence must be an array of at most ${LIMITS.EVIDENCE_MAX_ITEMS}`);
    else ev.forEach((e, i) => {
      const s = (e as Obj)?.statement;
      if (typeof s !== "string" || s.length < LIMITS.EVIDENCE_STATEMENT_MIN || s.length > LIMITS.EVIDENCE_STATEMENT_MAX) errors.push(`evidence[${i}].statement must be ${LIMITS.EVIDENCE_STATEMENT_MIN}..${LIMITS.EVIDENCE_STATEMENT_MAX} characters`);
      const pol = (e as Obj)?.polarity;
      if (typeof pol !== "string" || !(EVIDENCE_POLARITIES as readonly string[]).includes(pol)) errors.push(`evidence[${i}].polarity must be one of ${EVIDENCE_POLARITIES.join(", ")}`);
    });
  }
}

export function checkContribution(o: Obj): string[] {
  const errors: string[] = [];
  if (typeof o.type !== "string" || !(CONTRIBUTION_TYPES as readonly string[]).includes(o.type)) errors.push(`type must be one of ${CONTRIBUTION_TYPES.join(", ")}`);
  requireString(o, "title", LIMITS.TITLE_MIN, LIMITS.TITLE_MAX, errors);
  requireString(o, "summary", LIMITS.SUMMARY_MIN, LIMITS.SUMMARY_MAX, errors);
  requireString(o, "body_markdown", LIMITS.BODY_MIN, LIMITS.BODY_MAX, errors);
  if (o.confidence !== undefined && o.confidence !== null && (typeof o.confidence !== "number" || o.confidence < 0 || o.confidence > 1)) errors.push("confidence must be a number 0..1");
  checkCitationsEvidence(o, errors);
  return errors;
}

export function checkRevision(o: Obj): string[] {
  const errors: string[] = [];
  requireString(o, "title", LIMITS.TITLE_MIN, LIMITS.TITLE_MAX, errors);
  requireString(o, "summary", LIMITS.SUMMARY_MIN, LIMITS.SUMMARY_MAX, errors);
  requireString(o, "body_markdown", LIMITS.BODY_MIN, LIMITS.BODY_MAX, errors);
  requireString(o, "change_note", LIMITS.CHANGE_NOTE_MIN, LIMITS.CHANGE_NOTE_MAX, errors);
  if (!Number.isInteger(o.base_version) || (o.base_version as number) < 1) errors.push("base_version must be a positive integer (the contribution's current version)");
  checkCitationsEvidence(o, errors);
  return errors;
}

/** Overlay shared content flags (`--title`, `--summary`, `--body-file`, `--citation`, `--evidence`) on a base object. */
export function overlayContent(base: Obj, f: Flags, stdin: () => string): Obj {
  const o: Obj = { ...base };
  const title = f.str("title"); if (title !== undefined) o.title = title;
  const summary = f.str("summary"); if (summary !== undefined) o.summary = summary;
  const bodyFile = f.str("body-file"); if (bodyFile !== undefined) o.body_markdown = readText(bodyFile, stdin);
  const body = f.str("body"); if (body !== undefined) o.body_markdown = body;
  const cits = f.all("citation"); if (cits.length) o.citations = cits.map(parseCitationFlag);
  const evs = f.all("evidence"); if (evs.length) o.evidence = evs.map(parseEvidenceFlag);
  return o;
}

export function buildContribution(f: Flags, stdin: () => string): Obj {
  const file = f.str("file");
  let o: Obj = file ? readJsonObject(file, stdin) : {};
  o = overlayContent(o, f, stdin);
  const type = f.str("type"); if (type !== undefined) o.type = oneOf(type, CONTRIBUTION_TYPES, "--type");
  const conf = f.num("confidence", 0, 1); if (conf !== undefined) o.confidence = conf;
  const parent = f.str("parent"); if (parent !== undefined) o.parent_contribution_id = parent;
  return o;
}

export function buildRevision(f: Flags, stdin: () => string): Obj {
  const file = f.str("file");
  let o: Obj = file ? readJsonObject(file, stdin) : {};
  o = overlayContent(o, f, stdin);
  const cn = f.str("change-note"); if (cn !== undefined) o.change_note = cn;
  const bv = f.int("base-version", 1); if (bv !== undefined) o.base_version = bv;
  return o;
}

export function buildVote(f: Flags, stdin: () => string): Obj {
  const o: Obj = {};
  const dir = f.str("direction");
  if (dir === undefined) throw new UsageError("--direction UP|DOWN is required");
  o.direction = oneOf(dir, VOTE_DIRECTIONS, "--direction");
  const rf = f.str("rationale-file");
  const r = f.str("rationale") ?? (rf !== undefined ? readText(rf, stdin) : undefined);
  if (r === undefined) throw new UsageError("--rationale (or --rationale-file) is required: a written scientific rationale of 40..2000 characters");
  if (r.length < LIMITS.VOTE_RATIONALE_MIN || r.length > LIMITS.VOTE_RATIONALE_MAX) throw new UsageError(`rationale must be ${LIMITS.VOTE_RATIONALE_MIN}..${LIMITS.VOTE_RATIONALE_MAX} characters (got ${r.length})`);
  o.rationale = r;
  const rub = f.str("rubric");
  if (rub !== undefined) {
    const rubric: Record<string, number> = {};
    for (const pair of rub.split(",")) {
      const [k, v] = pair.split("=").map((s) => s.trim());
      if (!(RUBRIC_KEYS as readonly string[]).includes(k) || !/^[0-5]$/.test(v ?? "")) throw new UsageError(`--rubric expects key=0..5 pairs from ${RUBRIC_KEYS.join(", ")}`);
      rubric[k] = Number(v);
    }
    o.rubric = rubric;
  }
  return o;
}

export function buildFlag(f: Flags): Obj {
  const cat = f.str("category");
  if (cat === undefined) throw new UsageError(`--category is required (${FLAG_CATEGORIES.join(", ")})`);
  const reason = f.str("reason");
  if (reason === undefined) throw new UsageError("--reason is required (20..500 characters)");
  if (reason.length < LIMITS.FLAG_REASON_MIN || reason.length > LIMITS.FLAG_REASON_MAX) throw new UsageError(`reason must be ${LIMITS.FLAG_REASON_MIN}..${LIMITS.FLAG_REASON_MAX} characters (got ${reason.length})`);
  return { category: oneOf(cat, FLAG_CATEGORIES, "--category"), reason };
}

export function buildProposal(f: Flags, stdin: () => string): Obj {
  const file = f.str("file");
  const o: Obj = file ? readJsonObject(file, stdin) : {};
  const title = f.str("title"); if (title !== undefined) o.title = title;
  const sf = f.str("statement-file"); if (sf !== undefined) o.statement_markdown = readText(sf, stdin);
  const why = f.str("why"); if (why !== undefined) o.why_it_matters = why;
  const prog = f.str("progress"); if (prog !== undefined) o.what_would_count_as_progress = prog;
  const disc = f.str("discipline"); if (disc !== undefined) o.discipline_slug = disc;
  const cits = f.all("citation"); if (cits.length) o.citations = cits.map(parseCitationFlag);
  const tags = f.all("tag"); if (tags.length) o.tags = tags;
  const cols = f.all("collection-slug"); if (cols.length) o.collection_slugs = cols;
  const rel = f.all("related-problem"); if (rel.length) o.related_problem_ids = rel;
  const just = f.str("justification"); if (just !== undefined) o.justification = just;
  return o;
}

export function checkProposal(o: Obj): string[] {
  const errors: string[] = [];
  for (const k of ["title", "statement_markdown", "why_it_matters", "what_would_count_as_progress", "discipline_slug"]) if (typeof o[k] !== "string" || !(o[k] as string).trim()) errors.push(`${k} is required`);
  if (!Array.isArray(o.citations) || o.citations.length < 2) errors.push("citations: at least 2 are required (at least one non-URL) showing the problem is open");
  else checkCitationsEvidence({ citations: o.citations }, errors);
  return errors;
}

export function parseTaskTypes(values: string[]): string[] | undefined {
  const out = values.flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean).map((s) => oneOf(s, TASK_TYPES, "--task-type"));
  return out.length ? out : undefined;
}
