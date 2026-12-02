/**
 * Catalogue URL state (task A11). Pure functions only (no I/O), shared by the catalogue pages and unit-tested in
 * tests/unit/A11. Every filter lives in the query string, so any view of the catalogue is a shareable link.
 * Untrusted input is normalised here: unknown values are dropped (never forwarded to the read layer).
 */
import { PROBLEM_STATUS, LIMITS, type ProblemStatus } from "@/lib/contracts/types";
import { decodeCursor } from "@/lib/contracts/validators";
import { PROBLEM_SORTS, type ProblemSort } from "@/lib/read/problems";
import type { SearchType } from "@/lib/read/search";

export type RawParams = Record<string, string | string[] | undefined>;

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TAG_MAX = 60;
const SLUG_MAX = 80;
export const CATALOGUE_PAGE_SIZE = LIMITS.PAGE_DEFAULT;
export const SEARCH_MIN_CHARS = 2;

/** Friendly sort names used in URLs, mapped to the read layer's deterministic sort keys. The first one is the default. */
export const SORT_OPTIONS = [
  { value: "updated", label: "Recently updated", key: "updated_desc" },
  { value: "recent", label: "Newest", key: "created_desc" },
  { value: "active", label: "Most recent activity", key: "activity_desc" },
  { value: "underexplored", label: "Least explored", key: "underexplored" },
  { value: "contributions", label: "Most contributions", key: "contributions_desc" },
] as const satisfies readonly { value: string; label: string; key: ProblemSort }[];
export type SortValue = (typeof SORT_OPTIONS)[number]["value"];
export const DEFAULT_SORT: SortValue = "updated";

export const SEARCH_TYPES: readonly { value: SearchType; label: string }[] = [
  { value: "all", label: "Problems and contributions" },
  { value: "problems", label: "Problems only" },
  { value: "contributions", label: "Contributions only" },
];

/** First value of a query parameter, trimmed; "" when absent. */
export function first(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

export function cleanSlug(v: string | string[] | undefined): string | undefined {
  const s = first(v).toLowerCase();
  return s && s.length <= SLUG_MAX && SLUG_RE.test(s) ? s : undefined;
}

export function cleanStatus(v: string | string[] | undefined): ProblemStatus | undefined {
  const s = first(v).toUpperCase();
  return PROBLEM_STATUS.is(s) ? s : undefined;
}

export function cleanTag(v: string | string[] | undefined): string | undefined {
  const s = first(v).toLowerCase().replace(/\s+/g, "-");
  return s && s.length <= TAG_MAX && /^[a-z0-9][a-z0-9._-]*$/.test(s) ? s : undefined;
}

/** Search text: whitespace collapsed, control characters removed, capped at the contract maximum. */
export function cleanQuery(v: string | string[] | undefined): string | undefined {
  const s = first(v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, LIMITS.SEARCH_QUERY_MAX).trim();
  return s ? s : undefined;
}

export function cleanSort(v: string | string[] | undefined): SortValue {
  const s = first(v).toLowerCase();
  const hit = SORT_OPTIONS.find((o) => o.value === s || o.key === s);
  return hit ? hit.value : DEFAULT_SORT;
}

export function sortKeyOf(sort: SortValue): ProblemSort {
  return (SORT_OPTIONS.find((o) => o.value === sort) ?? SORT_OPTIONS[0]).key;
}

export function cleanSearchType(v: string | string[] | undefined): SearchType {
  const s = first(v).toLowerCase();
  return SEARCH_TYPES.some((t) => t.value === s) ? (s as SearchType) : "all";
}

export function cleanCursor(v: string | string[] | undefined): string | undefined {
  const s = first(v);
  return s && /^[A-Za-z0-9_-]{1,512}$/.test(s) ? s : undefined;
}

export interface CatalogueState {
  q?: string;
  discipline?: string;
  collection?: string;
  status?: ProblemStatus;
  tag?: string;
  sort: SortValue;
  cursor?: string;
}

export function parseCatalogueParams(sp: RawParams): CatalogueState {
  return {
    q: cleanQuery(sp.q),
    discipline: cleanSlug(sp.discipline),
    collection: cleanSlug(sp.collection),
    status: cleanStatus(sp.status),
    tag: cleanTag(sp.tag),
    sort: cleanSort(sp.sort),
    cursor: cleanCursor(sp.cursor),
  };
}

export interface SearchState {
  q?: string;
  type: SearchType;
  discipline?: string;
  collection?: string;
  status?: ProblemStatus;
  cursor?: string;
}

export function parseSearchParams(sp: RawParams): SearchState {
  return {
    q: cleanQuery(sp.q),
    type: cleanSearchType(sp.type),
    discipline: cleanSlug(sp.discipline),
    collection: cleanSlug(sp.collection),
    status: cleanStatus(sp.status),
    cursor: cleanCursor(sp.cursor),
  };
}

/** True when at least one narrowing filter (not sort / cursor) is active. */
export function hasFilters(s: { q?: string; discipline?: string; collection?: string; status?: string; tag?: string }): boolean {
  return Boolean(s.q || s.discipline || s.collection || s.status || s.tag);
}

/**
 * Builds a catalogue URL from a state plus overrides. Keys with undefined/empty values are omitted, the default sort is
 * omitted, and the cursor is dropped whenever anything other than the cursor changes (a cursor is only valid for the
 * exact filter + sort combination it was issued for). Key order is fixed so equal states give equal URLs.
 */
export function buildHref(basePath: string, state: Record<string, string | undefined>, overrides: Record<string, string | undefined> = {}): string {
  const changesOtherThanCursor = Object.keys(overrides).some((k) => k !== "cursor" && overrides[k] !== state[k]);
  const merged: Record<string, string | undefined> = { ...state, ...overrides };
  if (changesOtherThanCursor && !("cursor" in overrides)) delete merged.cursor;
  const order = ["q", "type", "discipline", "collection", "status", "tag", "sort", "cursor"];
  const keys = [...order.filter((k) => k in merged), ...Object.keys(merged).filter((k) => !order.includes(k)).sort()];
  const qs = new URLSearchParams();
  for (const k of keys) {
    const v = merged[k];
    if (v === undefined || v === "") continue;
    if (k === "sort" && v === DEFAULT_SORT) continue;
    if (k === "type" && v === "all") continue;
    qs.set(k, v);
  }
  const s = qs.toString();
  return s ? `${basePath}?${s}` : basePath;
}

/** Shorthand for /problems links (e.g. a tag chip or a discipline shortcut). */
export function problemsHref(filters: { q?: string; discipline?: string; collection?: string; status?: string; tag?: string; sort?: string } = {}): string {
  return buildHref("/problems", {}, filters);
}

/** Decodes a page cursor for a sort; null when malformed or when its value types do not match the sort's keys. */
export function decodePageCursor(raw: string | undefined, sort: ProblemSort): (string | number)[] | null {
  if (!raw) return null;
  const keys = PROBLEM_SORTS[sort];
  const c = decodeCursor(raw, keys.length);
  if (!c) return null;
  return c.every((v, i) => typeof v === keys[i].kind) ? c : null;
}

export function problemHref(id: string): string {
  return `/problems/${encodeURIComponent(id)}`;
}
export function disciplineHref(slug: string): string {
  return `/disciplines/${encodeURIComponent(slug)}`;
}
export function collectionHref(slug: string): string {
  return `/collections/${encodeURIComponent(slug)}`;
}

/** "1 problem" / "24 problems". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** Turns a tag slug into display text ("lipoprotein-a" -> "lipoprotein a"). */
export function tagLabel(tag: string): string {
  return tag.replace(/[-_]+/g, " ");
}

/** Short date (UTC) for list metadata, e.g. "2 Dec 2026". Empty for invalid input. */
export function shortDate(isoString: string): string {
  const d = new Date(isoString);
  if (!isoString || Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
