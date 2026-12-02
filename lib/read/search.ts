/**
 * Public search across problems and contributions (A06).
 * Candidates come from Postgres: full-text (`search_tsv` GIN, websearch_to_tsquery 'english') OR trigram-indexed title ILIKE,
 * restricted to the public views. Relevance is then computed deterministically in the Worker (field-weighted term matches,
 * rounded to 4 decimals) because no ranking RPC exists in the A03 schema; ordering is rank DESC, id ASC, kind ASC.
 */
import type { DbClient } from "../db/client";
import { PUBLIC_VIEWS } from "../db/rpc";
import type { Page } from "../contracts/types";
import { decodeCursor, encodeCursor } from "../contracts/validators";
import { ApiError } from "../api/errors";
import { Query } from "./query";
import { textCondition } from "./problems";

export type SearchType = "problems" | "contributions" | "all";
export interface SearchHit { kind: "problem" | "contribution"; id: string; title: string; snippet: string; rank: number; problem_id?: string; slug?: string }

const CANDIDATES = 500;
const STOP = new Set(["the", "a", "an", "of", "in", "on", "and", "or", "to", "for", "by", "is", "are", "how", "what", "why", "does", "do", "with", "from", "that", "this", "as", "at", "be", "not"]);

export function queryTerms(q: string): string[] {
  const words = q.toLowerCase().replace(/[^a-z0-9α-ω\s-]+/g, " ").split(/[\s-]+/).filter((w) => w.length > 1 && !STOP.has(w));
  return [...new Set(words)].slice(0, 20);
}

/** Crude stem: match words sharing a prefix (min 4 chars, or the whole term when shorter). */
function stem(t: string): string {
  return t.length <= 4 ? t : t.slice(0, Math.max(4, t.length - 2));
}
function hits(text: string, terms: string[]): number {
  if (!terms.length) return 0;
  const words = text.toLowerCase().split(/[^a-z0-9α-ω]+/);
  let n = 0;
  for (const t of terms) {
    const s = stem(t);
    if (words.some((w) => w.startsWith(s))) n++;
  }
  return n / terms.length;
}

/** Deterministic relevance in [0, 2]: title 1.0, summary 0.4, phrase-in-title bonus 0.6. */
export function relevance(q: string, title: string, summary: string): number {
  const terms = queryTerms(q);
  const phrase = q.toLowerCase().replace(/\s+/g, " ").trim();
  let r = 1.0 * hits(title, terms) + 0.4 * hits(summary, terms);
  if (phrase.length >= 3 && title.toLowerCase().includes(phrase)) r += 0.6;
  return Math.round(r * 10_000) / 10_000;
}

export function snippet(q: string, text: string, max = 200): string {
  const clean = text.replace(/[#*_`>\[\]]/g, "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const terms = queryTerms(q);
  const lower = clean.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(stem(t));
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = Math.max(0, at < 0 ? 0 : at - 60);
  const s = clean.slice(start, start + max);
  return (start > 0 ? "…" : "") + s + (start + max < clean.length ? "…" : "");
}

export function compareHits(a: SearchHit, b: SearchHit): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
}

/** In-memory keyset page over a fully sorted array (cursor = [rank, id, kind] of the last item). */
export function pageAfter(sorted: SearchHit[], limit: number, cursorRaw: string | null): Page<SearchHit> {
  let start = 0;
  if (cursorRaw) {
    const c = decodeCursor(cursorRaw, 3);
    if (!c || typeof c[0] !== "number" || typeof c[1] !== "string" || typeof c[2] !== "string") {
      throw new ApiError("VALIDATION_FAILED", "Invalid cursor.", { details: [{ field: "cursor", issue: "invalid" }] });
    }
    const pivot: SearchHit = { rank: c[0], id: c[1], kind: c[2] as SearchHit["kind"], title: "", snippet: "" };
    start = sorted.findIndex((h) => compareHits(h, pivot) > 0);
    if (start < 0) start = sorted.length;
  }
  const items = sorted.slice(start, start + limit);
  const last = items[items.length - 1];
  return { items, next_cursor: start + limit < sorted.length && last ? encodeCursor([last.rank, last.id, last.kind]) : null, limit };
}

export async function search(db: DbClient, q: string, type: SearchType, limit: number, cursor: string | null): Promise<Page<SearchHit>> {
  const cond = textCondition(q);
  const tasks: Promise<SearchHit[]>[] = [];
  if (type !== "contributions") {
    tasks.push(db.select<{ id: string; slug: string; title: string; summary: string }>(PUBLIC_VIEWS.problems,
      new Query("id,slug,title,summary").where(cond).order([{ col: "id", dir: "asc", kind: "string" }]).limit(CANDIDATES).toString())
      .then(({ rows }) => rows.map((r) => ({ kind: "problem" as const, id: r.id, slug: r.slug, title: r.title, snippet: snippet(q, r.summary), rank: relevance(q, r.title, r.summary) }))));
  }
  if (type !== "problems") {
    tasks.push(db.select<{ id: string; problem_id: string; title: string; summary: string }>(PUBLIC_VIEWS.contributions,
      new Query("id,problem_id,title,summary").where(cond).order([{ col: "id", dir: "asc", kind: "string" }]).limit(CANDIDATES).toString())
      .then(({ rows }) => rows.map((r) => ({ kind: "contribution" as const, id: r.id, problem_id: r.problem_id, title: r.title, snippet: snippet(q, r.summary), rank: relevance(q, r.title, r.summary) }))));
  }
  const all = (await Promise.all(tasks)).flat().sort(compareHits);
  return pageAfter(all, limit, cursor);
}
