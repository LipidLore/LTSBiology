/**
 * Dynamic sitemap entries read from the public API (task A10). Every function is best effort: on any failure it
 * returns what it has so far (possibly nothing) and never throws, so the sitemap always serves its static entries.
 */
import type { Page, ProblemSummary } from "./contracts";

export const MAX_PROBLEM_URLS = 5000;

async function getJson(url: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const PROBLEM_RE = /^LTSB-\d{4,6}$/;

export async function listProblemEntries(origin: string, fetchImpl: typeof fetch = fetch): Promise<{ id: string; updated_at: string }[]> {
  const out: { id: string; updated_at: string }[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PROBLEM_URLS / 100 && out.length < MAX_PROBLEM_URLS; page++) {
    const q = new URLSearchParams({ limit: "100", sort: "id_asc" });
    if (cursor) q.set("cursor", cursor);
    const body = (await getJson(`${origin}/api/v1/problems?${q}`, 3000, fetchImpl)) as Page<ProblemSummary> | null;
    if (!body || !Array.isArray(body.items)) break;
    for (const p of body.items) if (p && typeof p.id === "string" && PROBLEM_RE.test(p.id)) out.push({ id: p.id, updated_at: String(p.updated_at ?? "") });
    cursor = typeof body.next_cursor === "string" ? body.next_cursor : null;
    if (!cursor) break;
  }
  return out;
}

export async function listSlugs(origin: string, kind: "disciplines" | "collections", fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const body = (await getJson(`${origin}/api/v1/${kind}`, 3000, fetchImpl)) as { items?: { slug?: unknown }[] } | null;
  if (!body || !Array.isArray(body.items)) return [];
  return body.items.map((i) => i?.slug).filter((s): s is string => typeof s === "string" && SLUG_RE.test(s));
}
