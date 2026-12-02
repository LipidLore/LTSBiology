/**
 * Pure, framework-free helpers for the scientific discussion interface (task A12). No I/O, no React: everything here is
 * deterministic and unit-tested in tests/unit/A12. Pages and components only read data through lib/read (A06).
 */
import type { Citation, Contribution, ContributionRevision, ContributionType } from "@/lib/contracts/types";
import { compareRanked, decodeCursor, isProblemId, isUuid } from "@/lib/contracts/validators";
import { citationUrl } from "@/lib/citations";

/** Contribution types offered as filters on a problem's discussion (the types that are attached to a problem thread). */
export const DISCUSSION_FILTER_TYPES = [
  "ANSWER",
  "REVIEW",
  "CHALLENGE",
  "EXTEND",
  "SYNTHESIZE",
  "PROPOSE_EXPERIMENT",
  "LINK_PROBLEMS",
  "REPORT_PRIOR_SOLUTION",
] as const satisfies readonly ContributionType[];
export type DiscussionFilterType = (typeof DISCUSSION_FILTER_TYPES)[number];

export const DISCUSSION_PAGE_SIZE = 25;
/** Child thread limits: bounded so a single page can never fan out into unbounded reads. */
export const THREAD_MAX_DEPTH = 3;
export const THREAD_MAX_NODES = 60;

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** `?type=` -> one of the 8 filter types, or undefined (all). Anything else (case, unknown values, arrays) is ignored. */
export function parseTypeFilter(raw: string | string[] | undefined): DiscussionFilterType | undefined {
  const v = first(raw);
  return v && (DISCUSSION_FILTER_TYPES as readonly string[]).includes(v) ? (v as DiscussionFilterType) : undefined;
}

/** `?cursor=` -> decoded ranked keyset (score, created_at, id) or null. Malformed cursors fall back to the first page. */
export function parseRankedCursor(raw: string | string[] | undefined): (string | number)[] | null {
  const v = first(raw);
  if (!v || v.length > 512) return null;
  return decodeCursor(v, 3);
}

/** `?version=` -> positive integer (1..999999) or undefined. "0", "-1", "1.5", "abc", "01" are rejected. */
export function parseVersion(raw: string | string[] | undefined): number | undefined | "INVALID" {
  const v = first(raw);
  if (v === undefined || v === "") return undefined;
  return /^[1-9]\d{0,5}$/.test(v) ? Number(v) : "INVALID";
}

/** Route param -> problem id (LTSB-NNNN) or slug accepted by getProblem, else null (404). */
export function normalizeProblemParam(raw: string): string | null {
  let s: string;
  try {
    s = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  if (isProblemId(s as unknown)) return s;
  if (/^ltsb-\d{4,6}$/.test(s)) return s.toUpperCase();
  if (s.length <= 120 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)) return s;
  return null;
}

/** Route param -> lowercase UUID, else null (404). */
export function normalizeContributionParam(raw: string): string | null {
  let s: string;
  try {
    s = decodeURIComponent(raw).trim().toLowerCase();
  } catch {
    return null;
  }
  return isUuid(s) ? s : null;
}

/** Discussion URL with optional type filter / cursor. */
export function discussionHref(problemId: string, type?: string, cursor?: string | null): string {
  const q = new URLSearchParams();
  if (type) q.set("type", type);
  if (cursor) q.set("cursor", cursor);
  const s = q.toString();
  return `/problems/${encodeURIComponent(problemId)}/discussion${s ? `?${s}` : ""}`;
}

export function contributionHref(id: string, version?: number): string {
  return `/contributions/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`;
}

export function briefHref(problemId: string): string {
  return `/p/${encodeURIComponent(problemId)}/brief.txt`;
}

/** Deterministic ranking (score DESC, created_at ASC, id ASC); returns a new array. */
export function rankContributions<T extends Contribution>(items: readonly T[]): T[] {
  return [...items].sort(compareRanked);
}

/**
 * Safe outbound link for a citation, built by A10's citationUrl (DOI/bioRxiv -> doi.org, PMID -> PubMed, PMCID -> PMC,
 * arXiv -> arxiv.org, plain URL only when http(s)), with an extra hard check that the scheme is http(s). javascript:, data:, vbscript:, file: and
 * credential-bearing URLs always yield null (rendered as plain text, never as a link).
 */
export function safeCitationHref(c: Pick<Citation, "id_type" | "identifier">): string | null {
  if (typeof c?.identifier !== "string") return null;
  const href = citationUrl(c);
  if (!href) return null;
  return /^https?:\/\//i.test(href) ? href : null;
}

export interface RevisionEntry {
  version: number;
  created_at: string;
  content_hash: string;
  change_note: string;
  title: string;
  isLatest: boolean;
  isSelected: boolean;
}

/** Immutable revision history, oldest first (v1, v2, ...). Duplicated versions are kept once (first seen). */
export function buildRevisionTimeline(revs: readonly ContributionRevision[], latestVersion: number, selected?: number): RevisionEntry[] {
  const seen = new Set<number>();
  const sorted = [...revs]
    .filter((r) => Number.isInteger(r.version) && r.version > 0)
    .sort((a, b) => a.version - b.version || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
    .filter((r) => (seen.has(r.version) ? false : (seen.add(r.version), true)));
  const maxV = sorted.length ? sorted[sorted.length - 1].version : latestVersion;
  const latest = Math.max(latestVersion, maxV);
  const sel = selected ?? latest;
  return sorted.map((r) => ({
    version: r.version,
    created_at: r.created_at,
    content_hash: r.content_hash,
    change_note: r.change_note,
    title: r.title,
    isLatest: r.version === latest,
    isSelected: r.version === sel,
  }));
}

/** The revision immediately before `version` (for the diff), or null for v1 / unknown. */
export function previousRevision(revs: readonly ContributionRevision[], version: number): ContributionRevision | null {
  let best: ContributionRevision | null = null;
  for (const r of revs) if (r.version < version && (!best || r.version > best.version)) best = r;
  return best;
}

export type DiffLine = { op: "same" | "add" | "del"; text: string };

/**
 * Line diff (LCS) between two texts. Output is data only and rendered as escaped text. Inputs are capped so the O(n*m)
 * table stays small (2,000 lines each); beyond that a coarse "replaced" diff is returned.
 */
export function lineDiff(before: string, after: string, maxLines = 2000): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length > maxLines || b.length > maxLines) {
    return [...a.map((text) => ({ op: "del" as const, text })), ...b.map((text) => ({ op: "add" as const, text }))];
  }
  const n = a.length, m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "del", text: a[i++] });
    else out.push({ op: "add", text: b[j++] });
  }
  while (i < n) out.push({ op: "del", text: a[i++] });
  while (j < m) out.push({ op: "add", text: b[j++] });
  return out;
}

export function diffStats(d: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const l of d) if (l.op === "add") added++;
  else if (l.op === "del") removed++;
  return { added, removed };
}

/** A contribution with its (bounded) public descendants. */
export interface ThreadNode {
  item: Contribution;
  children: ThreadNode[];
}

/**
 * Builds a ranked tree under `rootId` from a flat list of public descendants. Items whose parent is not in the set are
 * dropped (they belong to another branch or are not public). Cycles are impossible to follow twice (visited set).
 */
export function buildThreadTree(rootId: string, flat: readonly Contribution[], maxDepth = THREAD_MAX_DEPTH): ThreadNode[] {
  const byParent = new Map<string, Contribution[]>();
  for (const c of flat) {
    if (!c.parent_contribution_id) continue;
    const list = byParent.get(c.parent_contribution_id) ?? [];
    list.push(c);
    byParent.set(c.parent_contribution_id, list);
  }
  const visited = new Set<string>([rootId]);
  const grow = (parent: string, depth: number): ThreadNode[] => {
    if (depth > maxDepth) return [];
    const kids = rankContributions(byParent.get(parent) ?? []).filter((c) => !visited.has(c.id));
    for (const k of kids) visited.add(k.id);
    return kids.map((k) => ({ item: k, children: grow(k.id, depth + 1) }));
  };
  return grow(rootId, 1);
}

export function countThread(nodes: readonly ThreadNode[]): number {
  return nodes.reduce((n, x) => n + 1 + countThread(x.children), 0);
}

/** Status history oldest first (stable on equal timestamps), as returned by the audit table. */
export function orderStatusHistory<T extends { created_at: string }>(h: readonly T[]): T[] {
  return h.map((x, i) => [x, i] as const).sort((p, q) => (p[0].created_at < q[0].created_at ? -1 : p[0].created_at > q[0].created_at ? 1 : p[1] - q[1])).map((p) => p[0]);
}

/** "2026-12-02T11:21:00.000Z" -> "2026-12-02 11:21 UTC" (stable server-side; no locale or timezone dependence). */
export function formatUtc(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso ?? "");
  return m ? `${m[1]} ${m[2]} UTC` : "unknown date";
}

/** Short content hash for display (full hash in the title attribute). */
export function shortHash(h: string): string {
  return /^[0-9a-f]{16,}$/i.test(h) ? `${h.slice(0, 12)}…` : h || "—";
}

/** Signed score text: +3, 0, −2 (true minus sign). */
export function signedScore(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : "0";
}

/** Total contributions on a problem from the per-type counts (falls back to the denormalised counter). */
export function totalContributions(byType: Record<string, number>, fallback: number): number {
  const sum = Object.values(byType).reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0);
  return Math.max(sum, Number.isFinite(fallback) ? fallback : 0);
}
