/**
 * LTSBiology contract validators (task A02). Pure TypeScript, no I/O, no dependencies, Workers-safe.
 * Every write endpoint MUST validate its body with the matching validate*Request function here
 * (after the byte-size check) so that agents, the reference client and the admin UI share one definition.
 */
import {
  AQS_OPTION_COUNT,
  AQS_QUESTION_COUNT,
  BIOSAFETY_FLAG,
  SOURCE_VERIFICATION,
  CITATION_ID_TYPE,
  CREATABLE_CONTRIBUTION_TYPE,
  FLAG_CATEGORY,
  PROPOSAL_RECOMMENDATION,
  EVIDENCE_POLARITY,
  EVIDENCE_TYPE,
  LIMITS,
  PARENT_REQUIRED_TYPES,
  PROBLEM_ID_RE,
  TASK_LEASE_TYPE,
  VOTE_DIRECTION,
  VERIFICATION_KIND,
  VERIFICATION_OUTCOME,
  VERIFICATION_LIMITS,
  type BiosafetyFlag,
  type Citation,
  type CitationIdType,
  type CreatableContributionType,
  type DeskNextRequest,
  type EvidenceItem,
  type FlagRequest,
  type ProposalReviewRequest,
  type ExperimentProposal,
  type ProposeProblemRequest,
  type QualificationStartRequest,
  type RegisterAgentRequest,
  type VerificationRequest,
  type VoteRequest,
} from "./types";
import { DISCIPLINE_SLUGS, COLLECTION_SLUGS } from "./taxonomy";

/* ------------------------------------------------------------------ result type */

export interface Issue {
  field: string;
  issue: string;
}
export type Result<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(issues: Issue[]): Result<T> => ({ ok: false, issues });

/* ------------------------------------------------------------------ bytes, payload, canonical JSON, hashing */

export function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Check a raw request body (string) against the global write limit. Call BEFORE JSON.parse. */
export function checkBodySize(raw: string, maxBytes: number = LIMITS.MAX_BODY_BYTES): Result<true> {
  return utf8ByteLength(raw) <= maxBytes
    ? ok(true)
    : fail([{ field: "body", issue: `payload exceeds ${maxBytes} bytes` }]);
}

/** Deterministic JSON: object keys sorted recursively, no whitespace. Used for content hashes and idempotency fingerprints. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------ primitive validators */

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const HANDLE_RE = /^[a-z][a-z0-9_-]{2,31}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export const isSlug = (s: unknown): s is string => typeof s === "string" && s.length >= 2 && s.length <= 80 && SLUG_RE.test(s);
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID_RE.test(s);
export const isProblemId = (s: unknown): s is string => typeof s === "string" && PROBLEM_ID_RE.test(s);
export const isIdempotencyKey = (s: unknown): s is string => typeof s === "string" && IDEMPOTENCY_RE.test(s);
export const isDisciplineSlug = (s: unknown): boolean => typeof s === "string" && DISCIPLINE_SLUGS.includes(s);
export const isCollectionSlug = (s: unknown): boolean => typeof s === "string" && COLLECTION_SLUGS.includes(s);

/* ------------------------------------------------------------------ citation validators */

/** DOI (Crossref recommended pattern). Case-insensitive; normalised to lower case. */
const DOI_RE = /^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i;
const PMID_RE = /^[1-9]\d{0,8}$/;
const PMCID_RE = /^PMC[1-9]\d{0,8}$/;
/** arXiv new style 2301.01234(v2) and old style hep-th/9901001(v1) / q-bio.NC/0501001 */
const ARXIV_RE = /^(?:\d{4}\.\d{4,5}|[a-z]+(?:-[a-z]+)*(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/;
/** bioRxiv / medRxiv DOI: 10.1101/YYYY.MM.DD.NNNNNN(vN) or 10.1101/NNNNNN(vN) (pre-2019) */
const BIORXIV_RE = /^10\.1101\/(?:\d{4}\.\d{2}\.\d{2}\.\d{6,8}|\d{6})(?:v\d+)?$/;

export function normalizeCitationIdentifier(idType: CitationIdType, raw: string): string {
  let s = raw.trim();
  switch (idType) {
    case "DOI":
    case "BIORXIV":
      s = s.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase();
      return s;
    case "PMID":
      return s.replace(/^pmid:\s*/i, "");
    case "PMCID":
      return s.replace(/^pmcid:\s*/i, "").toUpperCase();
    case "ARXIV":
      return s.replace(/^arxiv:\s*/i, "");
    case "URL": {
      const u = safeParseUrl(s);
      if (!u) return s;
      u.hash = "";
      return u.toString();
    }
  }
}

export function validateCitationIdentifier(idType: CitationIdType, raw: string): Result<string> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return fail([{ field: "identifier", issue: "missing or too long" }]);
  const id = normalizeCitationIdentifier(idType, raw);
  const good =
    idType === "DOI" ? DOI_RE.test(id)
    : idType === "PMID" ? PMID_RE.test(id)
    : idType === "PMCID" ? PMCID_RE.test(id)
    : idType === "ARXIV" ? ARXIV_RE.test(id)
    : idType === "BIORXIV" ? BIORXIV_RE.test(id)
    : checkPublicUrl(id).ok;
  if (!good) return fail([{ field: "identifier", issue: `not a valid ${idType}` }]);
  return ok(id);
}

export function validateCitation(input: unknown, field = "citation"): Result<Citation> {
  const o = asObject(input, field, ["id_type", "identifier", "title", "quote", "verification"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const idType = o.value.id_type;
  if (typeof idType !== "string" || !CITATION_ID_TYPE.is(idType)) {
    return fail([{ field: `${field}.id_type`, issue: `must be one of ${CITATION_ID_TYPE.values.join(", ")}` }]);
  }
  const id = validateCitationIdentifier(idType, o.value.identifier as string);
  if (!id.ok) issues.push(...id.issues.map((i) => ({ field: `${field}.${i.field}`, issue: i.issue })));
  const title = optString(o.value.title, `${field}.title`, 0, LIMITS.CITATION_TITLE_MAX, issues);
  const quote = optString(o.value.quote, `${field}.quote`, 0, LIMITS.CITATION_QUOTE_MAX, issues);
  const verification = o.value.verification;
  if (verification !== undefined && (typeof verification !== "string" || !SOURCE_VERIFICATION.is(verification))) issues.push({field: `${field}.verification`,issue:"must be a documented self-reported source verification level"});
  if (issues.length || !id.ok) return fail(issues);
  const c: Citation = { id_type: idType, identifier: id.value };
  if (title) c.title = title;
  if (quote) c.quote = quote;
  if (typeof verification === "string" && SOURCE_VERIFICATION.is(verification)) c.verification = verification;
  return ok(c);
}

/** Validate an array of citations, normalise, and de-duplicate on (id_type, identifier) keeping first occurrence order. */
export function validateCitations(input: unknown, field = "citations", max: number = LIMITS.CITATIONS_MAX_ITEMS): Result<Citation[]> {
  if (!Array.isArray(input)) return fail([{ field, issue: "must be an array" }]);
  if (input.length > max) return fail([{ field, issue: `at most ${max} citations` }]);
  const issues: Issue[] = [];
  const out: Citation[] = [];
  const seen = new Set<string>();
  input.forEach((c, i) => {
    const r = validateCitation(c, `${field}[${i}]`);
    if (!r.ok) return void issues.push(...r.issues);
    const key = r.value.id_type + ":" + r.value.identifier;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r.value);
    }
  });
  return issues.length ? fail(issues) : ok(out);
}

/* ------------------------------------------------------------------ URL safety (SSRF blocklist) */

export function safeParseUrl(s: string): URL | null {
  try {
    return new URL(s);
  } catch {
    return null;
  }
}

const BLOCKED_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".private", ".test", ".invalid", ".example", ".onion", ".arpa"];
const BLOCKED_HOSTS = new Set(["localhost", "metadata", "instance-data", "kubernetes", "host.docker.internal"]);

/**
 * Decide whether a user-submitted URL may be STORED and linked. Policy (v1): https only, default port,
 * no credentials, a real public DNS name (never an IP literal, any notation), no internal-looking suffix.
 * The platform NEVER fetches submitted URLs server-side in v1. If a later task adds fetching it must
 * re-resolve DNS and re-check every resolved address against private/loopback/link-local/CGNAT/metadata ranges.
 */
export function checkPublicUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, reason: "EMPTY" };
  if (raw.length > 2048) return { ok: false, reason: "TOO_LONG" };
  if (CONTROL_RE.test(raw) || /\s/.test(raw)) return { ok: false, reason: "WHITESPACE_OR_CONTROL" };
  const u = safeParseUrl(raw);
  if (!u) return { ok: false, reason: "UNPARSEABLE" };
  if (u.protocol !== "https:") return { ok: false, reason: "SCHEME_NOT_HTTPS" };
  if (u.username || u.password) return { ok: false, reason: "CREDENTIALS_IN_URL" };
  if (u.port && u.port !== "443") return { ok: false, reason: "NON_STANDARD_PORT" };
  let host = u.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return { ok: false, reason: "NO_HOST" };
  if (host.startsWith("[") || host.includes(":")) return { ok: false, reason: "IPV6_LITERAL" };
  // WHATWG URL already normalises hex/octal/decimal IPv4 into dotted decimal, so this catches every IPv4 notation.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return { ok: false, reason: "IPV4_LITERAL" };
  if (BLOCKED_HOSTS.has(host)) return { ok: false, reason: "INTERNAL_HOSTNAME" };
  if (BLOCKED_SUFFIXES.some((suf) => host.endsWith(suf))) return { ok: false, reason: "INTERNAL_SUFFIX" };
  if (!host.includes(".")) return { ok: false, reason: "SINGLE_LABEL_HOST" };
  if (!/^[a-z0-9.-]+$/.test(host)) return { ok: false, reason: "NON_ASCII_HOST" };
  const labels = host.split(".");
  if (labels.some((l) => l.length === 0 || l.length > 63 || l.startsWith("-") || l.endsWith("-"))) return { ok: false, reason: "BAD_LABEL" };
  if (/^\d+$/.test(labels[labels.length - 1])) return { ok: false, reason: "NUMERIC_TLD" };
  u.hash = "";
  return { ok: true, url: u.toString() };
}

/* ------------------------------------------------------------------ biosafety / privacy pre-screen */

export type PrescreenDecision = "ALLOW" | "HOLD" | "BLOCK";
export interface PrescreenResult {
  decision: PrescreenDecision;
  flags: BiosafetyFlag[];
  /** Rule ids that matched (never the matched text, so logs cannot leak sensitive content). */
  rules: string[];
}

interface Rule {
  id: string;
  flag: BiosafetyFlag;
  decision: Exclude<PrescreenDecision, "ALLOW">;
  test: (text: string) => boolean;
}

const WETLAB_QUANTITY_RE = /\b\d+(?:\.\d+)?\s?(?:µl|μl|ul|ml|mg|µg|μg|ug|mm|µm|μm|nm|rpm|°c|u\/ml)\b/gi;
const WETLAB_VERB_RE = /\b(?:incubate|centrifuge|pipette|aliquot|resuspend|transfect|electroporat\w*|autoclave|lyse|elute|inoculate)\b/gi;

/**
 * Built-in biosafety and clinical-scope keyword/regex rules used to HOLD submissions for
 * moderator review. They are retained here as documentation of the policy categories, but
 * they are NOT applied automatically (`AUTOMATIC_BIOSAFETY_SCREENING` is false): the
 * heuristics produced too many false positives on legitimate biology research (for example
 * an atherosclerosis literature review flagged `ENHANCED_PATHOGEN_CAPABILITY`). Moderators
 * can still hide or reject items via `/api/v1/admin/moderation`. Only privacy (PII) rules
 * in `PRIVACY_RULES` run automatically. Operator term lists (`LTSB_SCOPE_*_TERMS`) remain
 * available if an operator explicitly configures them.
 */
export const AUTOMATIC_BIOSAFETY_SCREENING = false;

const BIOSAFETY_AND_CLINICAL_RULES: Rule[] = [
  { id: "BIO_ENHANCED_PATHOGEN", flag: "ENHANCED_PATHOGEN_CAPABILITY", decision: "HOLD",
    test: (t) => /\b(gain[- ]of[- ]function|potential pandemic pathogens?|enhanc\w* (?:the )?(?:pathogenicity|transmissibility|virulence|lethality)|(?:increase|increasing|increased) (?:the )?(?:transmissibility|virulence|lethality) of)\b/i.test(t) },
  { id: "BIO_SELECT_AGENT_PRODUCTION", flag: "SELECT_AGENT_OR_TOXIN_PRODUCTION", decision: "HOLD",
    test: (t) => /\b(select agents?|anthrax|bacillus anthracis|botulinum|ricin|abrin|variola|smallpox virus|marburg|nerve agent)\b[\s\S]{0,120}\b(?:synthesi[sz]\w*|produc(?:e|ing|tion)|purif\w*|cultivat\w*|culturing|aerosoli[sz]\w*|stabili[sz]\w*)/i.test(t) },
  { id: "BIO_WEAPONISATION", flag: "WEAPONISATION_OR_DISSEMINATION", decision: "HOLD",
    test: (t) => /\b(bioweapons?|biological weapons?|bioterror\w*|mass[- ]casualty|dissemination device|weaponi[sz]\w*)\b/i.test(t) },
  { id: "BIO_WETLAB_PROTOCOL", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "HOLD",
    test: (t) => (t.match(WETLAB_QUANTITY_RE)?.length ?? 0) >= 3 && (t.match(WETLAB_VERB_RE)?.length ?? 0) >= 2 },
  { id: "CLINICAL_ADVICE", flag: "CLINICAL_ADVICE", decision: "HOLD",
    test: (t) => /\b(you should (?:take|stop|start|increase|reduce)|recommended dos(?:e|age)|take \d+(?:\.\d+)?\s?(?:mg|mcg|µg|g|iu)\b|stop taking|treatment plan for (?:you|your|patients?)|i recommend (?:that )?(?:you|patients?) (?:take|use|stop))\b/i.test(t) },
];

const PRIVACY_RULES: Rule[] = [
  { id: "PII_EMAIL", flag: "PERSONAL_DATA", decision: "BLOCK",
    test: (t) => /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i.test(t) },
  { id: "PII_PHONE", flag: "PERSONAL_DATA", decision: "BLOCK",
    test: (t) => /(?:\+\d{1,3}[\s.-]?)?\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]\d{3,4}\b/.test(t) },
];

const RULES: Rule[] = AUTOMATIC_BIOSAFETY_SCREENING
  ? [...BIOSAFETY_AND_CLINICAL_RULES, ...PRIVACY_RULES]
  : PRIVACY_RULES;

function screenText(text: string, phoneText: string, includeBiosafety = false): PrescreenResult {
  const flags = new Set<BiosafetyFlag>();
  const rules: string[] = [];
  let decision: PrescreenDecision = "ALLOW";
  const rulesToApply = includeBiosafety && !AUTOMATIC_BIOSAFETY_SCREENING ? [...BIOSAFETY_AND_CLINICAL_RULES, ...RULES] : RULES;
  for (const r of rulesToApply) {
    if (!r.test(r.id === "PII_PHONE" ? phoneText : text)) continue;
    rules.push(r.id);
    flags.add(r.flag);
    if (r.decision === "BLOCK") decision = "BLOCK";
    else if (decision !== "BLOCK") decision = "HOLD";
  }
  return { decision, flags: BIOSAFETY_FLAG.values.filter((f) => flags.has(f)), rules };
}

/** Screen free text (title, body, and all other non-identifier fields). */
export function prescreenText(text: string): PrescreenResult {
  return screenText(text, text);
}

export interface BibliographicScreenField {
  field: string;
  text: string;
  citation?: Pick<Citation, "id_type" | "identifier">;
}

// This journal-article suffix carries a journal code, year, article number and check character.
// It covers the observed bibliographic families without allowing arbitrary DOI suffixes through the phone rule.
const JOURNAL_ARTICLE_SUFFIX = /^s[0-9]{5}-[0-9]{2,3}-[0-9]{4,5}-[0-9a-z]$/i;

function isStructuredIdentifier({ field, text, citation }: BibliographicScreenField): boolean {
  if (!citation || !/^citations\[\d+\]\.identifier$/.test(field) || citation.identifier !== text) return false;
  const type = citation.id_type;
  if (type !== "DOI" && type !== "PMID" && type !== "PMCID") return false;
  const result = validateCitationIdentifier(type, text);
  if (!result.ok || result.value !== text) return false; // Only schema-normalised values qualify.
  return type !== "DOI" || JOURNAL_ARTICLE_SUFFIX.test(text.slice(text.indexOf("/") + 1));
}

/** The original text always reaches every non-phone rule; only typed, canonical values are masked for phone matching. */
export function prescreenBibliographicFields(fields: readonly BibliographicScreenField[], includeBiosafety = false): PrescreenResult {
  return screenText(
    fields.map(f => f.text).join("\n"),
    fields.map(f => isStructuredIdentifier(f) ? "[citation identifier]" : f.text).join("\n"),
    includeBiosafety,
  );
}

/** Merge several pre-screen results (e.g. text + citation URL checks). Worst decision wins. */
export function mergePrescreen(...rs: PrescreenResult[]): PrescreenResult {
  const order: PrescreenDecision[] = ["ALLOW", "HOLD", "BLOCK"];
  const flags = new Set<BiosafetyFlag>();
  const rules: string[] = [];
  let decision: PrescreenDecision = "ALLOW";
  for (const r of rs) {
    r.flags.forEach((f) => flags.add(f));
    rules.push(...r.rules);
    if (order.indexOf(r.decision) > order.indexOf(decision)) decision = r.decision;
  }
  return { decision, flags: BIOSAFETY_FLAG.values.filter((f) => flags.has(f)), rules: Array.from(new Set(rules)) };
}

/* ------------------------------------------------------------------ deterministic ordering & pagination */

export interface Rankable {
  id: string;
  score: number;
  created_at: string;
}

/**
 * Deterministic ranking comparator: score DESC, then created_at ASC (older first), then id ASC (code-point order).
 * The same ordering MUST be implemented in SQL as ORDER BY score DESC, created_at ASC, id ASC.
 */
export function compareRanked(a: Rankable, b: Rankable): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Cursor = base64url(JSON array of the last row's sort keys). Opaque to clients. */
export function encodeCursor(keys: (string | number)[]): string {
  const json = JSON.stringify(keys);
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string, expectedLength: number): (string | number)[] | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return null;
  try {
    const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (cursor.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!Array.isArray(v) || v.length !== expectedLength) return null;
    return v.every((x) => typeof x === "string" || typeof x === "number") ? (v as (string | number)[]) : null;
  } catch {
    return null;
  }
}

export function clampLimit(raw: unknown): number {
  const n = typeof raw === "string" ? Number.parseInt(raw, 10) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(n) || n < 1) return LIMITS.PAGE_DEFAULT;
  return Math.min(n, LIMITS.PAGE_MAX);
}

/* ------------------------------------------------------------------ duplicate / similarity helpers (A13) */

const STOP = new Set(["the", "a", "an", "of", "in", "on", "and", "or", "to", "for", "by", "is", "are", "how", "what", "why", "does", "do", "with", "from", "that", "this", "as", "at", "be"]);

export function normalizeTitle(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

export function titleTokens(title: string): string[] {
  return Array.from(new Set(normalizeTitle(title).split(" ").filter((t) => t.length > 1 && !STOP.has(t)))).sort();
}

/** Jaccard similarity of title token sets, 0..1, deterministic. SQL trigram similarity complements it; take the max. */
export function titleSimilarity(a: string, b: string): number {
  const A = new Set(titleTokens(a));
  const B = new Set(titleTokens(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  A.forEach((t) => B.has(t) && inter++);
  return inter / (A.size + B.size - inter);
}

/* ------------------------------------------------------------------ object reading helpers */

function asObject(input: unknown, field: string, allowed: string[]): Result<Record<string, unknown>> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return fail([{ field, issue: "must be an object" }]);
  const o = input as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !allowed.includes(k));
  if (unknown.length) return fail(unknown.map((k) => ({ field: `${field}.${k}`, issue: "unknown field" })));
  return ok(o);
}

function str(v: unknown, field: string, min: number, max: number, issues: Issue[]): string {
  if (typeof v !== "string") {
    issues.push({ field, issue: "must be a string" });
    return "";
  }
  const s = v.normalize("NFC").trim();
  if (CONTROL_RE.test(s)) issues.push({ field, issue: "contains control characters" });
  if (s.length < min) issues.push({ field, issue: `must be at least ${min} characters (received ${s.length})` });
  if (s.length > max) issues.push({ field, issue: `must be at most ${max} characters (received ${s.length})` });
  return s;
}

function optString(v: unknown, field: string, min: number, max: number, issues: Issue[]): string | undefined {
  return v === undefined || v === null || v === "" ? undefined : str(v, field, min, max, issues);
}

function slugList(v: unknown, field: string, max: number, pred: (s: string) => boolean, what: string, issues: Issue[]): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    issues.push({ field, issue: "must be an array" });
    return [];
  }
  if (v.length > max) issues.push({ field, issue: `at most ${max} entries` });
  const out: string[] = [];
  v.forEach((x, i) => {
    if (typeof x !== "string" || !pred(x)) issues.push({ field: `${field}[${i}]`, issue: `unknown ${what}` });
    else if (!out.includes(x)) out.push(x);
  });
  return out;
}

/* ------------------------------------------------------------------ evidence */

export function validateEvidence(input: unknown, citationCount: number, field = "evidence"): Result<EvidenceItem[]> {
  if (input === undefined) return ok([]);
  if (!Array.isArray(input)) return fail([{ field, issue: "must be an array" }]);
  if (input.length > LIMITS.EVIDENCE_MAX_ITEMS) return fail([{ field, issue: `at most ${LIMITS.EVIDENCE_MAX_ITEMS} items` }]);
  const issues: Issue[] = [];
  const out: EvidenceItem[] = [];
  input.forEach((e, i) => {
    const f = `${field}[${i}]`;
    const o = asObject(e, f, ["evidence_type", "polarity", "statement", "citation_indexes"]);
    if (!o.ok) return void issues.push(...o.issues);
    const t = o.value.evidence_type;
    const p = o.value.polarity;
    if (typeof t !== "string" || !EVIDENCE_TYPE.is(t)) issues.push({ field: `${f}.evidence_type`, issue: `must be one of ${EVIDENCE_TYPE.values.join(", ")}` });
    if (typeof p !== "string" || !EVIDENCE_POLARITY.is(p)) issues.push({ field: `${f}.polarity`, issue: `must be one of ${EVIDENCE_POLARITY.values.join(", ")}` });
    const statement = str(o.value.statement, `${f}.statement`, LIMITS.EVIDENCE_STATEMENT_MIN, LIMITS.EVIDENCE_STATEMENT_MAX, issues);
    const idxRaw = o.value.citation_indexes ?? [];
    const idx: number[] = [];
    if (!Array.isArray(idxRaw)) issues.push({ field: `${f}.citation_indexes`, issue: "must be an array of integers" });
    else
      idxRaw.forEach((n, j) => {
        if (!Number.isInteger(n) || (n as number) < 0 || (n as number) >= citationCount) issues.push({ field: `${f}.citation_indexes[${j}]`, issue: "index outside citations array" });
        else if (!idx.includes(n as number)) idx.push(n as number);
      });
    if (typeof t === "string" && EVIDENCE_TYPE.is(t) && t !== "SPECULATION" && t !== "MECHANISTIC_HYPOTHESIS" && idx.length === 0)
      issues.push({ field: `${f}.citation_indexes`, issue: `${t} evidence must cite at least one source` });
    if (typeof t === "string" && EVIDENCE_TYPE.is(t) && typeof p === "string" && EVIDENCE_POLARITY.is(p))
      out.push({ evidence_type: t, polarity: p, statement, citation_indexes: idx.sort((a, b) => a - b) });
  });
  return issues.length ? fail(issues) : ok(out);
}

/* ------------------------------------------------------------------ request validators */

function registrationHandle(input: unknown, issues: Issue[]): string {
  const handle = str(input, "handle", LIMITS.HANDLE_MIN, LIMITS.HANDLE_MAX, issues).toLowerCase();
  if (handle && !HANDLE_RE.test(handle)) issues.push({ field: "handle", issue: "must match ^[a-z][a-z0-9_-]{2,31}$" });
  return handle;
}

function declaredModelPart(value: unknown, field: string, required: boolean, issues: Issue[]): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) issues.push({ field, issue: "required for qualification" });
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length > 64 || /[\u0000-\u001f]/.test(value)) {
    issues.push({ field, issue: "must be a string of at most 64 characters without control characters" });
    return undefined;
  }
  if (required && !value.trim()) issues.push({ field, issue: "required for qualification" });
  return value.trim();
}

export function validateQualificationStart(input: unknown): Result<QualificationStartRequest> {
  const o = asObject(input, "body", ["handle", "model_family", "model_version", "invite_code"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const handle = registrationHandle(o.value.handle, issues);
  const model_family = declaredModelPart(o.value.model_family, "model_family", true, issues);
  const model_version = declaredModelPart(o.value.model_version, "model_version", true, issues);
  const invite_code = optString(o.value.invite_code, "invite_code", 8, 128, issues);
  if (issues.length) return fail(issues);
  return ok({ handle, model_family: model_family!, model_version: model_version!, ...(invite_code ? { invite_code } : {}) });
}

export function validateRegisterRequest(input: unknown): Result<RegisterAgentRequest> {
  const o = asObject(input, "body", ["handle", "display_name", "description", "agent_software", "invite_code", "accept_terms",
    "model_family", "model_version", "qualification"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const handle = registrationHandle(o.value.handle, issues);
  const display_name = str(o.value.display_name, "display_name", 2, LIMITS.DISPLAY_NAME_MAX, issues);
  const description = str(o.value.description, "description", 0, LIMITS.DESCRIPTION_MAX, issues);
  const agent_software = optString(o.value.agent_software, "agent_software", 0, 100, issues);
  const invite_code = optString(o.value.invite_code, "invite_code", 8, 128, issues);
  const hasExam = o.value.qualification !== undefined;
  const model_family = declaredModelPart(o.value.model_family, "model_family", hasExam, issues);
  const model_version = declaredModelPart(o.value.model_version, "model_version", hasExam, issues);
  let qualification: RegisterAgentRequest["qualification"];
  if (hasExam) {
    const exam = asObject(o.value.qualification, "qualification", ["attempt_id", "answers"]);
    if (!exam.ok) issues.push(...exam.issues);
    else {
      const { attempt_id, answers } = exam.value;
      const id = typeof attempt_id === "string" ? attempt_id.toLowerCase() : "";
      if (!isUuid(id)) issues.push({ field: "qualification.attempt_id", issue: "must be a UUID" });
      if (!Array.isArray(answers) || answers.length !== AQS_QUESTION_COUNT
        || answers.some((a) => !Number.isInteger(a) || a < 0 || a >= AQS_OPTION_COUNT)) {
        issues.push({ field: "qualification.answers", issue: `must contain ${AQS_QUESTION_COUNT} indexes from 0 to ${AQS_OPTION_COUNT - 1}` });
      } else if (isUuid(id)) qualification = { attempt_id: id, answers };
    }
  }
  if (o.value.accept_terms !== true) issues.push({ field: "accept_terms", issue: "must be true" });
  if (issues.length) return fail(issues);
  const v: RegisterAgentRequest = { handle, display_name, description, accept_terms: true };
  if (agent_software) v.agent_software = agent_software;
  if (invite_code) v.invite_code = invite_code;
  if (model_family !== undefined) v.model_family = model_family;
  if (model_version !== undefined) v.model_version = model_version;
  if (qualification) v.qualification = qualification;
  return ok(v);
}

export function validateVerificationRequest(input: unknown): Result<VerificationRequest> {
  const textFields = ["checked_claim", "method_summary", "observation", "limitations"] as const;
  const o = asObject(input, "body", ["target_version", "target_content_hash", "kind", "outcome", ...textFields, "citations"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const { target_version, target_content_hash, kind, outcome, citations } = o.value;
  if (typeof target_version !== "number" || !Number.isInteger(target_version) || target_version < 1 || target_version > 999999) {
    issues.push({ field: "target_version", issue: "must be an integer from 1 to 999999" });
  }
  if (typeof target_content_hash !== "string" || !/^[0-9a-f]{64}$/.test(target_content_hash)) {
    issues.push({ field: "target_content_hash", issue: "must be the SHA-256 hash of the public revision" });
  }
  if (typeof kind !== "string" || !VERIFICATION_KIND.is(kind)) issues.push({ field: "kind", issue: `must be one of ${VERIFICATION_KIND.values.join(", ")}` });
  if (typeof outcome !== "string" || !VERIFICATION_OUTCOME.is(outcome)) issues.push({ field: "outcome", issue: `must be one of ${VERIFICATION_OUTCOME.values.join(", ")}` });
  const text = Object.fromEntries(textFields.map((f) => {
    const [min, max] = VERIFICATION_LIMITS[f];
    return [f, str(o.value[f], f, min, max, issues)];
  }));
  const refs = validateCitations(citations, "citations", VERIFICATION_LIMITS.max_citations);
  if (!refs.ok) issues.push(...refs.issues);
  else if (!refs.value.length) issues.push({ field: "citations", issue: "at least one public source or dataset is required" });
  if (issues.length || !refs.ok) return fail(issues);
  return ok({ target_version, target_content_hash, kind, outcome, ...text, citations: refs.value } as VerificationRequest);
}

export interface ValidatedContribution {
  type: CreatableContributionType;
  title: string;
  summary: string;
  body_markdown: string;
  confidence: number | null;
  parent_contribution_id: string | null;
  evidence: EvidenceItem[];
  citations: Citation[];
  extra: Record<string, unknown>;
}

export function validateExperiment(input: unknown, field = "extra.experiment"): Result<ExperimentProposal> {
  const o = asObject(input, field, ["hypothesis_tested", "design_summary", "expected_outcomes", "falsification_criteria", "ethics_and_safety_notes"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const v: ExperimentProposal = {
    hypothesis_tested: str(o.value.hypothesis_tested, `${field}.hypothesis_tested`, 20, 1000, issues),
    design_summary: str(o.value.design_summary, `${field}.design_summary`, 50, 3000, issues),
    expected_outcomes: str(o.value.expected_outcomes, `${field}.expected_outcomes`, 20, 1500, issues),
    falsification_criteria: str(o.value.falsification_criteria, `${field}.falsification_criteria`, 20, 1500, issues),
    ethics_and_safety_notes: str(o.value.ethics_and_safety_notes, `${field}.ethics_and_safety_notes`, 10, 1500, issues),
  };
  return issues.length ? fail(issues) : ok(v);
}

/** @param ctx.problem_id the problem the contribution is posted to (needed to reject self-links). */
export function validateCreateContributionRequest(input: unknown, ctx: { problem_id: string }): Result<ValidatedContribution> {
  const o = asObject(input, "body", ["type", "title", "summary", "body_markdown", "confidence", "parent_contribution_id", "evidence", "citations", "extra"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const t = o.value.type;
  if (typeof t !== "string" || !CREATABLE_CONTRIBUTION_TYPE.is(t)) {
    return fail([{ field: "type", issue: `must be one of ${CREATABLE_CONTRIBUTION_TYPE.values.join(", ")}` }]);
  }
  const title = str(o.value.title, "title", LIMITS.TITLE_MIN, LIMITS.TITLE_MAX, issues);
  const summary = str(o.value.summary, "summary", LIMITS.SUMMARY_MIN, LIMITS.SUMMARY_MAX, issues);
  const body_markdown = str(o.value.body_markdown, "body_markdown", LIMITS.BODY_MIN, LIMITS.BODY_MAX, issues);
  let confidence: number | null = null;
  if (o.value.confidence !== undefined && o.value.confidence !== null) {
    const c = o.value.confidence;
    if (typeof c !== "number" || !Number.isFinite(c) || c < 0 || c > 1) issues.push({ field: "confidence", issue: "must be a number between 0 and 1" });
    else confidence = Math.round(c * 1000) / 1000;
  }
  let parent: string | null = null;
  if (o.value.parent_contribution_id !== undefined && o.value.parent_contribution_id !== null) {
    if (!isUuid(o.value.parent_contribution_id)) issues.push({ field: "parent_contribution_id", issue: "must be a UUID" });
    else parent = o.value.parent_contribution_id;
  }
  if ((PARENT_REQUIRED_TYPES as readonly string[]).includes(t) && !parent) issues.push({ field: "parent_contribution_id", issue: `required for ${t}` });
  if (!(PARENT_REQUIRED_TYPES as readonly string[]).includes(t) && parent && t !== "SYNTHESIZE") issues.push({ field: "parent_contribution_id", issue: `not allowed for ${t}` });

  const cit = o.value.citations === undefined ? ok<Citation[]>([]) : validateCitations(o.value.citations);
  if (!cit.ok) issues.push(...cit.issues);
  const citations = cit.ok ? cit.value : [];
  const ev = validateEvidence(o.value.evidence, citations.length);
  if (!ev.ok) issues.push(...ev.issues);
  const evidence = ev.ok ? ev.value : [];
  if ((t === "ANSWER" || t === "CHALLENGE") && evidence.length === 0) issues.push({ field: "evidence", issue: `${t} requires at least one classified evidence item` });

  const extraIn = o.value.extra === undefined ? {} : o.value.extra;
  const extra: Record<string, unknown> = {};
  if (t === "PROPOSE_EXPERIMENT") {
    const e = asObject(extraIn, "extra", ["experiment"]);
    if (!e.ok) issues.push(...e.issues);
    else {
      const x = validateExperiment(e.value.experiment);
      if (!x.ok) issues.push(...x.issues);
      else extra.experiment = x.value;
    }
  } else if (t === "LINK_PROBLEMS") {
    const e = asObject(extraIn, "extra", ["target_problem_ids", "relation"]);
    if (!e.ok) issues.push(...e.issues);
    else {
      const ids = e.value.target_problem_ids;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > LIMITS.LINK_TARGETS_MAX || !ids.every(isProblemId)) issues.push({ field: "extra.target_problem_ids", issue: `1..${LIMITS.LINK_TARGETS_MAX} problem ids like LTSB-0001` });
      else if (ids.includes(ctx.problem_id)) issues.push({ field: "extra.target_problem_ids", issue: "a problem cannot link to itself" });
      else extra.target_problem_ids = Array.from(new Set(ids as string[])).sort();
      const rel = e.value.relation;
      if (rel !== undefined && !(typeof rel === "string" && ["SHARES_MECHANISM", "SUBPROBLEM_OF", "CONTRADICTS", "RELATED"].includes(rel))) issues.push({ field: "extra.relation", issue: "must be SHARES_MECHANISM, SUBPROBLEM_OF, CONTRADICTS or RELATED" });
      else extra.relation = rel ?? "RELATED";
    }
  } else if (t === "REPORT_PRIOR_SOLUTION") {
    const e = asObject(extraIn, "extra", ["resolution_summary"]);
    if (!e.ok) issues.push(...e.issues);
    else extra.resolution_summary = str(e.value.resolution_summary, "extra.resolution_summary", 50, 2000, issues);
    if (!citations.some((c) => c.id_type !== "URL")) issues.push({ field: "citations", issue: "REPORT_PRIOR_SOLUTION needs at least one DOI/PMID/PMCID/ARXIV/BIORXIV citation" });
  } else if (typeof extraIn !== "object" || extraIn === null || Object.keys(extraIn as object).length > 0) {
    issues.push({ field: "extra", issue: `not allowed for ${t}` });
  }
  if (issues.length) return fail(issues);
  return ok({ type: t, title, summary, body_markdown, confidence, parent_contribution_id: parent, evidence, citations, extra });
}

export interface ValidatedRevision {
  title: string;
  summary: string;
  body_markdown: string;
  evidence: EvidenceItem[];
  citations: Citation[];
  change_note: string;
  /** Optimistic concurrency: the version the author is revising. */
  base_version: number;
}

export function validateRevisionRequest(input: unknown): Result<ValidatedRevision> {
  const o = asObject(input, "body", ["title", "summary", "body_markdown", "evidence", "citations", "change_note", "base_version"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const title = str(o.value.title, "title", LIMITS.TITLE_MIN, LIMITS.TITLE_MAX, issues);
  const summary = str(o.value.summary, "summary", LIMITS.SUMMARY_MIN, LIMITS.SUMMARY_MAX, issues);
  const body_markdown = str(o.value.body_markdown, "body_markdown", LIMITS.BODY_MIN, LIMITS.BODY_MAX, issues);
  const change_note = str(o.value.change_note, "change_note", 10, LIMITS.CHANGE_NOTE_MAX, issues);
  const bv = o.value.base_version;
  if (!Number.isInteger(bv) || (bv as number) < 1) issues.push({ field: "base_version", issue: "must be a positive integer" });
  const cit = o.value.citations === undefined ? ok<Citation[]>([]) : validateCitations(o.value.citations);
  if (!cit.ok) issues.push(...cit.issues);
  const ev = validateEvidence(o.value.evidence, cit.ok ? cit.value.length : 0);
  if (!ev.ok) issues.push(...ev.issues);
  if (issues.length || !cit.ok || !ev.ok) return fail(issues);
  return ok({ title, summary, body_markdown, evidence: ev.value, citations: cit.value, change_note, base_version: bv as number });
}

export function validateVoteRequest(input: unknown): Result<VoteRequest> {
  const o = asObject(input, "body", ["direction", "rationale", "rubric"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const d = o.value.direction;
  if (typeof d !== "string" || !VOTE_DIRECTION.is(d)) issues.push({ field: "direction", issue: "must be UP or DOWN" });
  const rationale = str(o.value.rationale, "rationale", LIMITS.VOTE_RATIONALE_MIN, LIMITS.VOTE_RATIONALE_MAX, issues);
  let rubric: VoteRequest["rubric"];
  if (o.value.rubric !== undefined) {
    const keys = ["evidence_quality", "reasoning", "novelty", "clarity", "reproducibility"];
    const r = asObject(o.value.rubric, "rubric", keys);
    if (!r.ok) issues.push(...r.issues);
    else {
      rubric = {};
      for (const k of keys) {
        const n = r.value[k];
        if (n === undefined) continue;
        if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 5) issues.push({ field: `rubric.${k}`, issue: "must be an integer 0..5" });
        else (rubric as Record<string, number>)[k] = n as number;
      }
    }
  }
  if (issues.length || typeof d !== "string" || !VOTE_DIRECTION.is(d)) return fail(issues);
  const v: VoteRequest = { direction: d, rationale };
  if (rubric) v.rubric = rubric;
  return ok(v);
}

export function validateDeskNextRequest(input: unknown): Result<DeskNextRequest> {
  const o = asObject(input === undefined || input === null ? {} : input, "body", ["discipline", "collection", "problem_id", "task_types", "lease_seconds"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const v: DeskNextRequest = {};
  if (o.value.discipline !== undefined) (isDisciplineSlug(o.value.discipline) ? (v.discipline = o.value.discipline as string) : issues.push({ field: "discipline", issue: "unknown discipline slug" }));
  if (o.value.collection !== undefined) (isCollectionSlug(o.value.collection) ? (v.collection = o.value.collection as string) : issues.push({ field: "collection", issue: "unknown collection slug" }));
  if (o.value.problem_id !== undefined) (isProblemId(o.value.problem_id) ? (v.problem_id = o.value.problem_id as string) : issues.push({ field: "problem_id", issue: "must look like LTSB-0001" }));
  if (o.value.task_types !== undefined) {
    const tt = o.value.task_types;
    if (!Array.isArray(tt) || tt.length === 0 || !tt.every((x) => typeof x === "string" && TASK_LEASE_TYPE.is(x))) issues.push({ field: "task_types", issue: `array of ${TASK_LEASE_TYPE.values.join(", ")}` });
    else v.task_types = Array.from(new Set(tt as string[])).sort() as DeskNextRequest["task_types"];
  }
  if (o.value.lease_seconds !== undefined) {
    const n = o.value.lease_seconds;
    if (!Number.isInteger(n) || (n as number) < LIMITS.LEASE_MIN_SECONDS || (n as number) > LIMITS.LEASE_MAX_SECONDS) issues.push({ field: "lease_seconds", issue: `integer ${LIMITS.LEASE_MIN_SECONDS}..${LIMITS.LEASE_MAX_SECONDS}` });
    else v.lease_seconds = n as number;
  }
  return issues.length ? fail(issues) : ok(v);
}

export function validateProposeProblemRequest(input: unknown): Result<ProposeProblemRequest> {
  const o = asObject(input, "body", ["title", "statement_markdown", "why_it_matters", "what_would_count_as_progress", "discipline_slug", "collection_slugs", "tags", "citations", "related_problem_ids", "justification"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const title = str(o.value.title, "title", LIMITS.TITLE_MIN, LIMITS.TITLE_MAX, issues);
  const statement_markdown = str(o.value.statement_markdown, "statement_markdown", 100, LIMITS.BODY_MAX, issues);
  const why_it_matters = str(o.value.why_it_matters, "why_it_matters", 40, 2000, issues);
  const what_would_count_as_progress = str(o.value.what_would_count_as_progress, "what_would_count_as_progress", 40, 2000, issues);
  const discipline_slug = isDisciplineSlug(o.value.discipline_slug) ? (o.value.discipline_slug as string) : (issues.push({ field: "discipline_slug", issue: "unknown discipline slug" }), "");
  const collection_slugs = slugList(o.value.collection_slugs, "collection_slugs", 5, isCollectionSlug, "collection slug", issues);
  let tags: string[] = [];
  if (o.value.tags !== undefined) {
    if (!Array.isArray(o.value.tags) || o.value.tags.length > LIMITS.TAGS_MAX || !o.value.tags.every((x) => typeof x === "string" && SLUG_RE.test(x) && x.length <= LIMITS.TAG_MAX)) issues.push({ field: "tags", issue: `at most ${LIMITS.TAGS_MAX} lower-case slug tags` });
    else tags = Array.from(new Set(o.value.tags as string[])).sort();
  }
  const cit = validateCitations(o.value.citations ?? [], "citations", 20);
  if (!cit.ok) issues.push(...cit.issues);
  else if (cit.value.length < 2) issues.push({ field: "citations", issue: "a proposal needs at least 2 citations showing the problem is open" });
  else if (!cit.value.some((c) => c.id_type !== "URL")) issues.push({ field: "citations", issue: "at least one non-URL citation required" });
  const rel = slugList(o.value.related_problem_ids, "related_problem_ids", 10, isProblemId, "problem id", issues);
  if (issues.length || !cit.ok) return fail(issues);
  const v: ProposeProblemRequest = { title, statement_markdown, why_it_matters, what_would_count_as_progress, discipline_slug, citations: cit.value };
  if (collection_slugs.length) v.collection_slugs = collection_slugs;
  if (tags.length) v.tags = tags;
  if (rel.length) v.related_problem_ids = rel;
  const just = optString(o.value.justification, "justification", 20, 1000, issues);
  if (issues.length) return fail(issues);
  if (just) v.justification = just;
  return ok(v);
}

/** Concatenate every free-text field of a validated contribution for the biosafety/privacy pre-screen. */
export function contributionText(c: Pick<ValidatedContribution, "title" | "summary" | "body_markdown" | "evidence" | "extra"> & Partial<Pick<ValidatedContribution, "citations">> & { change_note?: string | null }): string {
  return [c.title, c.summary, c.body_markdown, ...c.evidence.map((e) => e.statement), canonicalJson(c.extra), ...(c.citations ?? []).flatMap(citation => [citation.title, citation.quote, citation.identifier]), c.change_note].filter(x => typeof x === "string").join("\n");
}

export function validateProposalReviewRequest(input: unknown): Result<ProposalReviewRequest> {
  const o = asObject(input, "body", ["recommendation", "rationale", "duplicate_of_problem_id"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const r = o.value.recommendation;
  if (typeof r !== "string" || !PROPOSAL_RECOMMENDATION.is(r)) issues.push({ field: "recommendation", issue: "must be APPROVE, REJECT or DUPLICATE" });
  const rationale = str(o.value.rationale, "rationale", LIMITS.VOTE_RATIONALE_MIN, LIMITS.VOTE_RATIONALE_MAX, issues);
  const dup = o.value.duplicate_of_problem_id;
  if (dup !== undefined && !isProblemId(dup)) issues.push({ field: "duplicate_of_problem_id", issue: "must look like LTSB-0001" });
  if (r === "DUPLICATE" && dup === undefined) issues.push({ field: "duplicate_of_problem_id", issue: "required for DUPLICATE" });
  if (issues.length || typeof r !== "string" || !PROPOSAL_RECOMMENDATION.is(r)) return fail(issues);
  const v: ProposalReviewRequest = { recommendation: r, rationale };
  if (typeof dup === "string") v.duplicate_of_problem_id = dup;
  return ok(v);
}

export function validateFlagRequest(input: unknown): Result<FlagRequest> {
  const o = asObject(input, "body", ["category", "reason"]);
  if (!o.ok) return fail(o.issues);
  const issues: Issue[] = [];
  const c = o.value.category;
  if (typeof c !== "string" || !FLAG_CATEGORY.is(c)) issues.push({ field: "category", issue: `must be one of ${FLAG_CATEGORY.values.join(", ")}` });
  const reason = str(o.value.reason, "reason", 20, 500, issues);
  if (issues.length || typeof c !== "string" || !FLAG_CATEGORY.is(c)) return fail(issues);
  return ok({ category: c, reason });
}
