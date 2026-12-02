/**
 * A04 catalogue loader + validator core (pure: only reads files under data/ and lib/contracts; no network).
 * Used by validate.ts, seed.ts and tests/unit/A04/*.
 * Content policy: the catalogue is high-level academic biology. No operational protocols, no hazardous-agent procedures.
 */
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CATALOGUE_TARGETS,
  COLLECTIONS,
  DISCIPLINES,
  PROBLEM_ID_RE,
  prescreenText,
  validateCitation,
} from "../../lib/contracts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CATALOGUE_DIR = join(ROOT, "data", "catalogue");

/* ------------------------------------------------------------------ types */
export interface RefInput { citekey: string; id_type: string; identifier: string; title: string; container_title?: string; year?: number | null; first_author?: string }
export interface CatalogueProblem {
  id: string; slug: string; title: string; scientific_question: string;
  background: { established_knowledge: string; open_questions: string };
  why_it_matters: string; what_would_count_as_progress: string;
  primary_discipline: string; secondary_disciplines: string[]; collections: string[]; tags: string[];
  relevant_observations: string[]; known_constraints: string[]; initial_references: RefInput[];
  status: "OPEN"; provenance: Record<string, unknown>;
}
export interface TaxonomyFile {
  disciplines: { slug: string; name: string; parent_slug: string | null }[];
  collections: { slug: string; name: string; discipline_slug: string }[];
}
export interface ReferencesFile { references: Record<string, { id_type: string; identifier: string; title: string; year?: number | null }> }
export interface Loaded {
  problems: { problem: CatalogueProblem; file: string; index: number }[];
  files: string[];
  references: ReferencesFile;
  taxonomy: TaxonomyFile;
  schema: JsonSchema;
  manifest: { problem_count: number; shards: { path: string; problem_count: number; sha256: string }[]; targets: Record<string, number> };
}

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;

export function loadCatalogue(dir: string = CATALOGUE_DIR, taxonomyPath: string = join(ROOT, "data", "taxonomy", "taxonomy.json")): Loaded {
  const pdir = join(dir, "problems");
  const files = readdirSync(pdir).filter((f) => f.endsWith(".json")).sort();
  const problems: Loaded["problems"] = [];
  for (const f of files) {
    const j = readJson<{ problems?: CatalogueProblem[] }>(join(pdir, f));
    (j.problems ?? []).forEach((problem, index) => problems.push({ problem, file: f, index }));
  }
  return {
    problems,
    files,
    references: readJson<ReferencesFile>(join(dir, "references", "references.v1.json")),
    taxonomy: readJson<TaxonomyFile>(taxonomyPath),
    schema: readJson<JsonSchema>(join(dir, "schema", "problem.schema.json")),
    manifest: readJson(join(dir, "MANIFEST.json")),
  };
}

export function shardSha256(dir: string, rel: string): string {
  return createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex");
}

/* ------------------------------------------------------------------ minimal JSON-schema subset validator (draft 2020-12 keywords used by problem.schema.json) */
export interface JsonSchema {
  type?: string | string[]; required?: string[]; properties?: Record<string, JsonSchema>; additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema; enum?: unknown[]; pattern?: string; minLength?: number; maxLength?: number; minItems?: number; maxItems?: number;
  [k: string]: unknown;
}
const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const typeOk = (v: unknown, t: string) => typeOf(v) === t || (t === "number" && typeof v === "number") || (t === "integer" && Number.isInteger(v));

export function validateAgainstSchema(value: unknown, schema: JsonSchema, path = "$"): string[] {
  const errs: string[] = [];
  if (schema.type) {
    const ts = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!ts.some((t) => typeOk(value, t))) return [`${path}: expected ${ts.join("|")}, got ${typeOf(value)}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push(`${path}: longer than ${schema.maxLength} (${value.length})`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${path}: does not match ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => errs.push(...validateAgainstSchema(v, schema.items as JsonSchema, `${path}[${i}]`)));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in o)) errs.push(`${path}.${r}: required`);
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(o)) {
      if (k in props) errs.push(...validateAgainstSchema(v, props[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unexpected property`);
    }
  }
  return errs;
}

/* ------------------------------------------------------------------ catalogue validation */
export interface ValidationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    problems: number; unique_slugs: number; unique_ids: number; references_used: number; citations_total: number;
    top_level_disciplines: number; top_level_disciplines_covered: number; uncovered_top_level: string[];
    disciplines_with_primary_problems: number; collection_counts: Record<string, number>; atherosclerosis_vascular: number;
    safety_flagged: number; shards: number;
  };
}

export const EXTRA_TARGETS = { MIN_ATHEROSCLEROSIS_COLLECTION: 20, ALL_TOP_LEVEL_COVERED: true } as const;
const REQUIRED_NONEMPTY = ["id", "slug", "title", "scientific_question", "why_it_matters", "what_would_count_as_progress", "primary_discipline"] as const;

export function validateCatalogue(L: Loaded, opts: { checkManifest?: boolean; dir?: string } = {}): ValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const err = (m: string) => errors.push(m);
  const disc = new Map(L.taxonomy.disciplines.map((d) => [d.slug, d]));
  const colls = new Set(L.taxonomy.collections.map((c) => c.slug));
  // taxonomy file must match the code contract exactly
  const codeD = new Set(DISCIPLINES.map((d) => d.slug));
  const codeC = new Set(COLLECTIONS.map((c) => c.slug));
  for (const s of codeD) if (!disc.has(s)) err(`taxonomy.json is missing contract discipline '${s}'`);
  for (const s of disc.keys()) if (!codeD.has(s)) err(`taxonomy.json has discipline '${s}' not in lib/contracts/taxonomy.ts`);
  for (const s of codeC) if (!colls.has(s)) err(`taxonomy.json is missing contract collection '${s}'`);
  for (const s of colls) if (!codeC.has(s)) err(`taxonomy.json has collection '${s}' not in lib/contracts/taxonomy.ts`);

  const ids = new Set<string>();
  const slugs = new Set<string>();
  const primaryCovered = new Set<string>();
  const anyCovered = new Set<string>();
  const collectionCounts: Record<string, number> = Object.fromEntries([...colls].map((c) => [c, 0]));
  let vascular = 0, citationsTotal = 0, flagged = 0;
  const refsUsed = new Set<string>();
  const topLevel = L.taxonomy.disciplines.filter((d) => d.parent_slug === null).map((d) => d.slug);
  const rollUp = (s: string): string => disc.get(s)?.parent_slug ?? s;

  for (const { problem: p, file, index } of L.problems) {
    const at = `${file}#${index}${(p as { id?: string })?.id ? ` (${p.id})` : ""}`;
    for (const m of validateAgainstSchema(p, L.schema, "$")) err(`${at} schema ${m}`);
    for (const f of REQUIRED_NONEMPTY) if (typeof p[f] !== "string" || p[f].trim() === "") err(`${at} required field '${f}' is empty`);
    if (!p || typeof p !== "object") continue;
    if (typeof p.id === "string") {
      if (!PROBLEM_ID_RE.test(p.id)) err(`${at} id does not match contract PROBLEM_ID_RE`);
      if (ids.has(p.id)) err(`${at} duplicate id ${p.id}`);
      ids.add(p.id);
    }
    if (typeof p.slug === "string") {
      if (slugs.has(p.slug)) err(`${at} duplicate slug ${p.slug}`);
      slugs.add(p.slug);
    }
    if (p.background) for (const k of ["established_knowledge", "open_questions"] as const) if (!p.background[k]?.trim()) err(`${at} background.${k} is empty`);
    for (const k of ["relevant_observations", "known_constraints"] as const) (p[k] ?? []).forEach((s, i) => { if (!String(s).trim()) err(`${at} ${k}[${i}] is empty`); });

    // taxonomy membership
    if (!disc.has(p.primary_discipline)) err(`${at} unknown primary_discipline '${p.primary_discipline}'`);
    else { primaryCovered.add(p.primary_discipline); anyCovered.add(p.primary_discipline); }
    const sec = p.secondary_disciplines ?? [];
    for (const s of sec) { if (!disc.has(s)) err(`${at} unknown secondary discipline '${s}'`); else anyCovered.add(s); }
    if (sec.includes(p.primary_discipline)) err(`${at} primary discipline repeated in secondary_disciplines`);
    if (new Set(sec).size !== sec.length) err(`${at} duplicate secondary_disciplines`);
    for (const c of p.collections ?? []) { if (!colls.has(c)) err(`${at} unknown collection '${c}'`); else collectionCounts[c]++; }
    if (new Set(p.collections ?? []).size !== (p.collections ?? []).length) err(`${at} duplicate collections`);
    if ((p.collections ?? []).includes("atherosclerosis")) vascular++;

    // citations: contract validator + reference library agreement
    const seenCite = new Set<string>();
    let hasStructured = false;
    (p.initial_references ?? []).forEach((r, i) => {
      const cv = validateCitation({ id_type: r.id_type, identifier: r.identifier, title: r.title }, `initial_references[${i}]`);
      if (!cv.ok) { cv.issues.forEach((x) => err(`${at} citation ${x.field}: ${x.issue}`)); return; }
      if (r.id_type !== "URL") hasStructured = true;
      const key = `${cv.value.id_type}:${cv.value.identifier}`;
      if (seenCite.has(key)) err(`${at} duplicate citation ${key}`);
      seenCite.add(key);
      citationsTotal++;
      refsUsed.add(r.citekey);
      const lib = L.references.references[r.citekey];
      if (!lib) err(`${at} citekey '${r.citekey}' missing from references.v1.json`);
      else {
        if (lib.id_type !== r.id_type || lib.identifier.toLowerCase() !== r.identifier.toLowerCase()) err(`${at} citekey '${r.citekey}' disagrees with references.v1.json (${lib.id_type}:${lib.identifier})`);
        if (lib.title.trim().toLowerCase() !== r.title.trim().toLowerCase()) warnings.push(`${at} title of '${r.citekey}' differs from reference library`);
      }
    });
    if ((p.initial_references ?? []).length < 2) err(`${at} needs >=2 initial references`);
    if (!hasStructured && (p.initial_references ?? []).length) err(`${at} needs at least one DOI/PMID/PMCID/arXiv/bioRxiv citation`);

    // safety pre-screen (same rules the API applies to submissions)
    const text = [p.title, p.scientific_question, p.background?.established_knowledge, p.background?.open_questions, p.why_it_matters,
      p.what_would_count_as_progress, ...(p.relevant_observations ?? []), ...(p.known_constraints ?? []), ...(p.tags ?? [])].filter(Boolean).join("\n");
    const ps = prescreenText(text);
    if (ps.decision !== "ALLOW") { flagged++; err(`${at} safety pre-screen ${ps.decision} (${ps.rules.join(",")})`); }
  }
  for (const [k, v] of Object.entries(L.references.references)) {
    if (!refsUsed.has(k)) warnings.push(`reference '${k}' is not used by any problem`);
    const cv = validateCitation({ id_type: v.id_type, identifier: v.identifier, title: v.title }, `references.${k}`);
    if (!cv.ok) cv.issues.forEach((x) => err(`references.v1.json ${x.field}: ${x.issue}`));
  }

  // thresholds
  const total = L.problems.length;
  if (total < CATALOGUE_TARGETS.MIN_PROBLEMS) err(`only ${total} problems; need >= ${CATALOGUE_TARGETS.MIN_PROBLEMS}`);
  if (ids.size !== total) err(`ids not unique (${ids.size}/${total})`);
  if (slugs.size !== total) err(`slugs not unique (${slugs.size}/${total})`);
  const covered = new Set([...anyCovered].map(rollUp));
  const uncovered = topLevel.filter((s) => !covered.has(s));
  if (uncovered.length) err(`top-level disciplines without any problem: ${uncovered.join(", ")}`);
  if (primaryCovered.size < CATALOGUE_TARGETS.MIN_DISCIPLINES_WITH_PROBLEMS) err(`only ${primaryCovered.size} disciplines with primary problems; need >= ${CATALOGUE_TARGETS.MIN_DISCIPLINES_WITH_PROBLEMS}`);
  if (vascular < CATALOGUE_TARGETS.MIN_ATHEROSCLEROSIS_VASCULAR) err(`atherosclerosis collection has ${vascular}; need >= ${CATALOGUE_TARGETS.MIN_ATHEROSCLEROSIS_VASCULAR}`);
  if ((collectionCounts["atherosclerosis"] ?? 0) < EXTRA_TARGETS.MIN_ATHEROSCLEROSIS_COLLECTION) err(`collection 'atherosclerosis' has ${collectionCounts["atherosclerosis"]}; need >= ${EXTRA_TARGETS.MIN_ATHEROSCLEROSIS_COLLECTION}`);

  // manifest consistency
  if (opts.checkManifest !== false) {
    const dir = opts.dir ?? CATALOGUE_DIR;
    if (L.manifest.problem_count !== total) err(`MANIFEST problem_count ${L.manifest.problem_count} != actual ${total}`);
    const listed = new Set(L.manifest.shards.map((s) => s.path.replace(/^problems\//, "")));
    for (const f of L.files) if (!listed.has(f)) err(`shard ${f} is not registered in MANIFEST.json`);
    for (const s of L.manifest.shards) {
      const n = L.problems.filter((x) => `problems/${x.file}` === s.path).length;
      if (n !== s.problem_count) err(`MANIFEST shard ${s.path} problem_count ${s.problem_count} != actual ${n}`);
      try { if (shardSha256(dir, s.path) !== s.sha256) err(`MANIFEST shard ${s.path} sha256 mismatch (regenerate with: npx tsx scripts/catalogue/validate.ts --update-manifest)`); } catch { err(`MANIFEST shard ${s.path} missing`); }
    }
  }

  return {
    ok: errors.length === 0, errors, warnings,
    stats: {
      problems: total, unique_slugs: slugs.size, unique_ids: ids.size, references_used: refsUsed.size, citations_total: citationsTotal,
      top_level_disciplines: topLevel.length, top_level_disciplines_covered: topLevel.length - uncovered.length, uncovered_top_level: uncovered,
      disciplines_with_primary_problems: primaryCovered.size, collection_counts: collectionCounts, atherosclerosis_vascular: vascular,
      safety_flagged: flagged, shards: L.files.length,
    },
  };
}

/* ------------------------------------------------------------------ seed mapping (pure) */
export interface SeedItem {
  id: string; slug: string; title: string; summary: string; scientific_question: string; statement_markdown: string; background: string;
  why_it_matters: string; what_would_count_as_progress: string; observations: string[]; constraints: string[]; status: "OPEN";
  discipline_slug: string; secondary_discipline_slugs: string[]; collection_slugs: string[]; tags: string[];
  seed_citations: { id_type: string; identifier: string; title: string }[]; provenance: Record<string, unknown>; source_kind: "CATALOGUE";
}

/** Map one authored problem to the `ltsb_import_problems` item shape. Deterministic: same input -> same output. */
export function toSeedItem(p: CatalogueProblem, shard?: string): SeedItem {
  const statement = [
    `## Scientific question\n\n${p.scientific_question}`,
    `## What is established\n\n${p.background.established_knowledge}`,
    `## What remains open\n\n${p.background.open_questions}`,
    `## Why it matters\n\n${p.why_it_matters}`,
    `## What would count as progress\n\n${p.what_would_count_as_progress}`,
  ].join("\n\n");
  const background = `Established knowledge: ${p.background.established_knowledge}\n\nOpen questions: ${p.background.open_questions}`;
  return {
    id: p.id, slug: p.slug, title: p.title, summary: p.scientific_question, scientific_question: p.scientific_question,
    statement_markdown: statement, background, why_it_matters: p.why_it_matters, what_would_count_as_progress: p.what_would_count_as_progress,
    observations: p.relevant_observations, constraints: p.known_constraints, status: "OPEN",
    discipline_slug: p.primary_discipline, secondary_discipline_slugs: p.secondary_disciplines, collection_slugs: p.collections, tags: p.tags,
    seed_citations: p.initial_references.map((r) => ({ id_type: r.id_type, identifier: r.identifier, title: r.title })),
    provenance: { ...p.provenance, ...(shard ? { shard } : {}), catalogue_version: "1.0.0", imported_by: "A04" },
    source_kind: "CATALOGUE",
  };
}

export function buildSeedItems(L: Loaded): SeedItem[] {
  return L.problems.map(({ problem, file }) => toSeedItem(problem, file.replace(/\.json$/, "")));
}
