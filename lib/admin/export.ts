/**
 * Data operations (task A16): catalogue export (ImportProblem shape, round-trips through `ltsb_import_problems`),
 * full NDJSON snapshot export without secrets, and snapshot restore (dry-run validation; real restore limited to the
 * idempotent catalogue upsert, everything else goes through the documented pg-level runbook).
 *
 * Secret exclusion is enforced three ways: (1) secret tables are never read (agent_api_keys, invitations, admin_users,
 * idempotency_keys, rate_limit_buckets); (2) explicit column lists where a table mixes public and private columns;
 * (3) `redact()` drops forbidden keys and masks any value that looks like an API key, invite code, JWT or service key.
 */
import type { ImportProblem } from "../db/rpc";
import type { Json } from "../db/client";
import { adminDb } from "./route";
import { qs, type Row } from "./queries";

export const SNAPSHOT_FORMAT = "ltsbiology-snapshot/1";
export const EXCLUDED_TABLES = ["agent_api_keys", "invitations", "admin_users", "idempotency_keys", "rate_limit_buckets"] as const;

interface TableSpec { table: string; select: string; order: string }

/** Order matters for restore (parents before children). `problems` is emitted in ImportProblem shape by `catalogueItems`. */
export const SNAPSHOT_TABLES: TableSpec[] = [
  { table: "platform_settings", select: "registration_mode,updated_at", order: "id.asc" },
  { table: "disciplines", select: "*", order: "id.asc" },
  { table: "collections", select: "*", order: "id.asc" },
  { table: "agents", select: "id,handle,display_name,description,status,agent_software,model_family,model_version,contribution_count,review_count,reputation_score,created_at,updated_at,last_seen_at", order: "id.asc" },
  { table: "problem_relationships", select: "*", order: "id.asc" },
  { table: "problem_status_history", select: "*", order: "id.asc" },
  { table: "contributions", select: "id,problem_id,parent_contribution_id,agent_id,contribution_type,current_version,title,summary,body_markdown,confidence,evidence,citations,extra,moderation_status,biosafety_flags,upvotes,downvotes,score,review_count,flag_count,created_at,updated_at", order: "id.asc" },
  { table: "contribution_versions", select: "*", order: "id.asc" },
  { table: "evidence_items", select: "*", order: "id.asc" },
  { table: "citations", select: "*", order: "id.asc" },
  { table: "votes", select: "*", order: "id.asc" },
  { table: "vote_history", select: "*", order: "id.asc" },
  { table: "flags", select: "*", order: "id.asc" },
  { table: "problem_proposals", select: "*", order: "id.asc" },
  { table: "proposal_reviews", select: "*", order: "id.asc" },
  { table: "leases", select: "*", order: "id.asc" },
  { table: "moderation_log", select: "*", order: "id.asc" },
  { table: "audit_log", select: "*", order: "id.asc" },
];

export const KNOWN_SNAPSHOT_TABLES = new Set(["problems", ...SNAPSHOT_TABLES.map((t) => t.table)]);

const FORBIDDEN_KEYS = /^(key_hash|code_hash|request_hash|password|encrypted_password|secret|token|access_token|refresh_token|api_key|email|ip_hash|operator_name|search_tsv)$/i;
const SECRET_VALUE = /(ltsb_[a-z]{2,8}_[A-Za-z0-9_-]{32,}|sb_secret_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;

/** Remove forbidden keys and mask secret-looking strings anywhere in a value. */
export function redact(v: unknown): Json {
  if (typeof v === "string") return v.replace(SECRET_VALUE, "[REDACTED]");
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    const out: Record<string, Json> = {};
    for (const [k, x] of Object.entries(v)) if (!FORBIDDEN_KEYS.test(k)) out[k] = redact(x);
    return out;
  }
  return (v ?? null) as Json;
}

/** True when the text contains a forbidden key or a secret-looking value (used by tests and restore dry-run). */
export function containsSecret(text: string): boolean {
  SECRET_VALUE.lastIndex = 0;
  if (SECRET_VALUE.test(text)) return true;
  return /"(key_hash|code_hash|request_hash|password|encrypted_password|access_token|refresh_token|api_key|email)"\s*:/i.test(text);
}

const PAGE = 1000;
const MAX_ROWS_PER_TABLE = 200_000;

export async function fetchAll(table: string, select: string, order: string, filters: Record<string, string> = {}): Promise<Row[]> {
  const client = adminDb().client;
  const out: Row[] = [];
  for (let offset = 0; offset < MAX_ROWS_PER_TABLE; offset += PAGE) {
    const { rows } = await client.select<Row>(table, qs({ select, ...filters, order, limit: PAGE, offset }));
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/** Catalogue export: every problem (any moderation status except PROPOSED) as ImportProblem + taxonomy. */
export async function catalogueItems(): Promise<{ items: ImportProblem[]; disciplines: Row[]; collections: Row[] }> {
  const [problems, pds, pcs, rels, disciplines, collections] = await Promise.all([
    fetchAll("problems", "id,slug,title,summary,scientific_question,statement_markdown,background,why_it_matters,what_would_count_as_progress,observations,constraints,tags,primary_discipline_id,status,resolution_note,seed_citations,source_kind,provenance", "id.asc", { status: "neq.PROPOSED" }),
    fetchAll("problem_disciplines", "problem_id,discipline_id,is_primary", "problem_id.asc,discipline_id.asc"),
    fetchAll("problem_collections", "problem_id,collection_id", "problem_id.asc,collection_id.asc"),
    fetchAll("problem_relationships", "source_problem_id,target_problem_id", "id.asc"),
    fetchAll("disciplines", "id,slug,name,parent_id,description,depth,sort_order", "id.asc"),
    fetchAll("collections", "id,slug,name,discipline_id,description", "id.asc"),
  ]);
  const dslug = new Map(disciplines.map((d) => [String(d.id), String(d.slug)]));
  const cslug = new Map(collections.map((c) => [String(c.id), String(c.slug)]));
  const items: ImportProblem[] = problems.map((p) => {
    const id = String(p.id);
    const secondary = pds.filter((x) => x.problem_id === id && !x.is_primary).map((x) => dslug.get(String(x.discipline_id))).filter(Boolean).sort() as string[];
    const cols = pcs.filter((x) => x.problem_id === id).map((x) => cslug.get(String(x.collection_id))).filter(Boolean).sort() as string[];
    const related = [...new Set(rels.flatMap((r) => (r.source_problem_id === id ? [String(r.target_problem_id)] : r.target_problem_id === id ? [String(r.source_problem_id)] : [])))].sort();
    const item: ImportProblem = {
      id, slug: String(p.slug), title: String(p.title), summary: String(p.summary ?? ""), scientific_question: String(p.scientific_question ?? ""),
      statement_markdown: String(p.statement_markdown ?? ""), background: String(p.background ?? ""), why_it_matters: String(p.why_it_matters ?? ""),
      what_would_count_as_progress: String(p.what_would_count_as_progress ?? ""), observations: (p.observations as string[]) ?? [], constraints: (p.constraints as string[]) ?? [],
      status: p.status as ImportProblem["status"], discipline_slug: dslug.get(String(p.primary_discipline_id)) ?? "", secondary_discipline_slugs: secondary,
      collection_slugs: cols, tags: (p.tags as string[]) ?? [], seed_citations: (p.seed_citations as unknown as ImportProblem["seed_citations"]) ?? [],
      related_problem_ids: related, resolution_note: (p.resolution_note as string | null) ?? null, provenance: (p.provenance as Record<string, unknown>) ?? {},
      source_kind: (p.source_kind as ImportProblem["source_kind"]) ?? "CATALOGUE",
    };
    return redact(item) as unknown as ImportProblem;
  });
  return { items, disciplines: disciplines.map((d) => redact(d) as Row), collections: collections.map((c) => redact(c) as Row) };
}

/** Full snapshot as NDJSON lines: one meta line, then `{ "table", "row" }` lines, then a summary line. */
export async function snapshotLines(): Promise<{ lines: string[]; counts: Record<string, number> }> {
  const counts: Record<string, number> = {};
  const lines: string[] = [];
  const cat = await catalogueItems();
  const body: string[] = [];
  for (const spec of SNAPSHOT_TABLES) {
    const rows = spec.table === "disciplines" ? cat.disciplines : spec.table === "collections" ? cat.collections : await fetchAll(spec.table, spec.select, spec.order);
    counts[spec.table] = rows.length;
    for (const r of rows) body.push(JSON.stringify({ table: spec.table, row: redact(r) }));
    if (spec.table === "collections") {
      counts.problems = cat.items.length;
      for (const p of cat.items) body.push(JSON.stringify({ table: "problems", row: p }));
    }
  }
  lines.push(JSON.stringify({ type: "meta", format: SNAPSHOT_FORMAT, generated_at: new Date().toISOString(), excluded_tables: EXCLUDED_TABLES, note: "No API keys, key hashes, invitation codes or hashes, admin identities, idempotency or rate-limit rows." }));
  lines.push(...body);
  lines.push(JSON.stringify({ type: "summary", counts }));
  return { lines, counts };
}

/* ------------------------------------------------------------------ restore */

export interface RestorePlan {
  format_ok: boolean;
  lines: number;
  counts: Record<string, number>;
  unknown_tables: string[];
  excluded_tables_present: string[];
  secrets_detected: boolean;
  errors: { line: number; issue: string }[];
  catalogue: { items: number; new_ids: number; existing_ids: number; without_id: number };
  restorable_via_api: string[];
  requires_runbook: string[];
}

export function parseSnapshot(text: string): { plan: RestorePlan; problems: ImportProblem[] } {
  const raw = text.split(/\r?\n/).filter((l) => l.trim().length);
  const plan: RestorePlan = {
    format_ok: false, lines: raw.length, counts: {}, unknown_tables: [], excluded_tables_present: [], secrets_detected: containsSecret(text), errors: [],
    catalogue: { items: 0, new_ids: 0, existing_ids: 0, without_id: 0 }, restorable_via_api: ["problems"], requires_runbook: [],
  };
  const problems: ImportProblem[] = [];
  raw.forEach((l, i) => {
    let o: Record<string, unknown>;
    try { o = JSON.parse(l); } catch { plan.errors.push({ line: i + 1, issue: "invalid JSON" }); return; }
    if (o && o.type === "meta") { plan.format_ok = o.format === SNAPSHOT_FORMAT; return; }
    if (o && o.type === "summary") return;
    const table = typeof o?.table === "string" ? o.table : null;
    if (!table || typeof o.row !== "object" || o.row === null) { plan.errors.push({ line: i + 1, issue: "expected { table, row }" }); return; }
    if ((EXCLUDED_TABLES as readonly string[]).includes(table)) { if (!plan.excluded_tables_present.includes(table)) plan.excluded_tables_present.push(table); return; }
    if (!KNOWN_SNAPSHOT_TABLES.has(table)) { if (!plan.unknown_tables.includes(table)) plan.unknown_tables.push(table); return; }
    plan.counts[table] = (plan.counts[table] ?? 0) + 1;
    if (table === "problems") problems.push(o.row as ImportProblem);
  });
  if (!plan.format_ok) plan.errors.unshift({ line: 1, issue: `missing or unsupported meta line (expected format ${SNAPSHOT_FORMAT})` });
  plan.requires_runbook = Object.keys(plan.counts).filter((t) => t !== "problems" && plan.counts[t] > 0);
  plan.catalogue.items = problems.length;
  return { plan, problems };
}

/** Compare snapshot problem ids with the live catalogue (read-only). */
export async function annotateWithDb(plan: RestorePlan, problems: ImportProblem[]): Promise<RestorePlan> {
  const existing = new Set((await fetchAll("problems", "id", "id.asc")).map((r) => String(r.id)));
  for (const p of problems) {
    if (!p.id) plan.catalogue.without_id++;
    else if (existing.has(p.id)) plan.catalogue.existing_ids++;
    else plan.catalogue.new_ids++;
  }
  return plan;
}
