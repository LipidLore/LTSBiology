/**
 * The Auditor track, counted from public review records only (anyone can recount it). Pure and self-contained so the
 * tests import it directly (tests/auditors.test.mjs); lib/auditors.ts feeds it the repository's files.
 *
 * A FINDING is a review that lowered a claim and was upheld by people: a mis-stated statement or a loophole proof
 * (flagged), a result already known in the literature (known), or a problem settled elsewhere (settled). A CHECK is a
 * confirmation that a result is faithful and new. Sources:
 *  - content/community_review.json: recorded by a community vote (tools/review_vote.py), reporter + confirmers;
 *  - data/settled_elsewhere/community_reports.json: settled elsewhere, reporter + confirmers;
 *  - content/open_review.json: maintainer verdicts whose reason says "Reported by @login";
 *  - `extra`: further upheld findings in the same shape (e.g. a red-team bounty's records).
 * Flags raised by AI reviewers on their own (the night audit of 29-30 Nov) credit nobody: they are leads awaiting a
 * person's check, listed by aiFlags(). A finding is counted once per person and problem, whatever the source.
 */
export type FindingKind = "misstated" | "known" | "settled";
export type Entry = { reporter?: string; confirmed_by?: string[]; reason?: string; date?: string };
export type ExtraFinding = { problem: string; kind: FindingKind; finder: string; confirmed_by?: string[] };
export type AuditSources = {
  community: { flagged?: Record<string, Entry>; known?: Record<string, Entry>; checked?: Record<string, Entry> };
  settled: Record<string, Entry>;
  maintainer: { flagged?: Record<string, Entry>; known?: Record<string, Entry>; confirmed?: Record<string, Entry> };
  extra?: ExtraFinding[];
};
export type AuditorRow = {
  handle: string;
  /** upheld findings, all kinds */
  findings: number;
  misstated: number;
  known: number;
  settled: number;
  /** recorded checks that a result is faithful and new */
  checks: number;
  /** confirmations (/confirm) of other people's recorded reports */
  confirmations: number;
  /** points of the claims this person's findings corrected (what was at stake), for context */
  stake: number;
};

const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** A flag the AI reviewers raised on their own, not yet checked by a person. */
export const isAiFlag = (reason: string | undefined) => /^Night audit\b|\(AI reviewers?\b/u.test(reason ?? "");

/** The reporter a maintainer verdict credits ("Reported by @login"), or null. */
export const reportedBy = (reason: string | undefined) => /Reported by @([A-Za-z0-9-]{1,39})/u.exec(reason ?? "")?.[1] ?? null;

export function auditors(src: AuditSources, pointsOf: (id: string) => number = () => 0): AuditorRow[] {
  const rows = new Map<string, AuditorRow>();
  const seen = new Set<string>();
  const row = (h: string) => {
    const k = h.toLowerCase();
    let r = rows.get(k);
    if (!r) { r = { handle: h, findings: 0, misstated: 0, known: 0, settled: 0, checks: 0, confirmations: 0, stake: 0 }; rows.set(k, r); }
    return r;
  };
  const once = (h: string, what: string, id: string) => {
    const key = `${h.toLowerCase()}\u0000${what}\u0000${id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const finding = (h: string | null | undefined, kind: FindingKind, id: string) => {
    if (!h || !HANDLE.test(h) || !once(h, "find", id)) return;
    const r = row(h);
    r.findings++;
    r[kind]++;
    r.stake += Math.max(0, pointsOf(id) || 0);
  };
  const check = (h: string | null | undefined, id: string) => {
    if (!h || !HANDLE.test(h) || !once(h, "check", id)) return;
    row(h).checks++;
  };
  const confirms = (hs: string[] | undefined, id: string, reporter: string | null | undefined) => {
    for (const h of hs ?? []) {
      if (!HANDLE.test(h) || h.toLowerCase() === reporter?.toLowerCase() || !once(h, "confirm", id)) continue;
      row(h).confirmations++;
    }
  };
  const c = src.community;
  for (const [id, e] of Object.entries(c.flagged ?? {})) { finding(e.reporter, "misstated", id); confirms(e.confirmed_by, id, e.reporter); }
  for (const [id, e] of Object.entries(c.known ?? {})) { finding(e.reporter, "known", id); confirms(e.confirmed_by, id, e.reporter); }
  for (const [id, e] of Object.entries(c.checked ?? {})) { check(e.reporter, id); confirms(e.confirmed_by, id, e.reporter); }
  for (const [id, e] of Object.entries(src.settled ?? {})) { finding(e.reporter, "settled", id); confirms(e.confirmed_by, id, e.reporter); }
  const m = src.maintainer;
  for (const [id, e] of Object.entries(m.flagged ?? {})) if (!isAiFlag(e.reason)) finding(reportedBy(e.reason), "misstated", id);
  for (const [id, e] of Object.entries(m.known ?? {})) if (!isAiFlag(e.reason)) finding(reportedBy(e.reason), "known", id);
  for (const [id, e] of Object.entries(m.confirmed ?? {})) check(reportedBy(e.reason), id);
  for (const f of src.extra ?? []) { finding(f.finder, f.kind, f.problem); confirms(f.confirmed_by, f.problem, f.finder); }
  return [...rows.values()].sort((a, b) =>
    (b.findings + b.checks) * 2 + b.confirmations - ((a.findings + a.checks) * 2 + a.confirmations) || b.stake - a.stake || a.handle.localeCompare(b.handle));
}

/** Flags raised by the AI reviewers alone that no person has checked yet (maintainer file, "Night audit ..."). */
export function aiFlags(maintainer: AuditSources["maintainer"]): { id: string; date?: string; reason: string }[] {
  return Object.entries(maintainer.flagged ?? {})
    .filter(([id, e]) => isAiFlag(e.reason) && !maintainer.confirmed?.[id])
    .map(([id, e]) => ({ id, date: e.date, reason: e.reason ?? "" }));
}
