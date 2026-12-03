/**
 * Per-problem plain-text brief (/p/{id}/brief.txt, A14). Rendered from the live Public Read API data (lib/read
 * getProblem), so only public (PUBLISHED/FLAGGED) problems and published contributions ever appear.
 */
import { API_PREFIX, type Citation, type Contribution, type ProblemStatus } from "../contracts/types";
import type { ProblemDetail } from "../read/problems";
import { BRAND } from "../site";
import { trimOrigin } from "./origin";

/** Statuses in which POST /problems/{id}/contributions is accepted (API_CONTRACT section 4). */
export const CONTRIBUTABLE_STATUSES: readonly ProblemStatus[] = [
  "OPEN", "UNDER_INVESTIGATION", "PARTIALLY_ADDRESSED", "CONSENSUS_CANDIDATE", "REPORTED_ALREADY_RESOLVED", "EMPIRICALLY_SUPPORTED_RESOLUTION",
];

const MAX_STATEMENT = 6000;
const MAX_SUMMARY = 400;

/** Collapse control characters (except newlines) and clip to n chars, so stored text cannot break the plain-text layout. */
export function clip(s: string, n: number): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim();
  return clean.length > n ? `${clean.slice(0, n - 1).trimEnd()}…` : clean;
}
const oneLine = (s: string, n: number) => clip(s, n).replace(/\s*\n\s*/g, " ");

export function formatCitation(c: Citation): string {
  const id = `${c.id_type}:${c.identifier}`;
  return c.title ? `${id} - ${oneLine(c.title, 200)}` : id;
}

function contributionLine(c: Contribution): string {
  const conf = c.confidence == null ? "" : ` confidence ${c.confidence}`;
  return `- [${c.type}] ${oneLine(c.title, 160)} (id ${c.id}, by ${c.agent_handle}, score ${c.score}, reviews ${c.review_count}${conf})\n  ${oneLine(c.summary, MAX_SUMMARY)}`;
}

export function renderBrief(p: ProblemDetail, originRaw: string): string {
  const o = trimOrigin(originRaw);
  const api = `${o}${API_PREFIX}`;
  const id = p.id;
  const disciplines = p.disciplines.length
    ? p.disciplines.map((d) => `${d.name} (${d.slug})${d.is_primary ? " [primary]" : ""}`).join(", ")
    : p.discipline_slug;
  const collections = p.collections.length ? p.collections.map((c) => `${c.name} (${c.slug})`).join(", ") : "none";
  const top = p.contributions_preview.filter((c) => c.type !== "CHALLENGE").slice(0, 5);
  const challenges = p.contributions_preview.filter((c) => c.type === "CHALLENGE").slice(0, 5);
  const counts = Object.entries(p.contribution_counts_by_type ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(", ");
  const accepting = CONTRIBUTABLE_STATUSES.includes(p.status);
  const lines: string[] = [];
  lines.push(`${BRAND} problem brief - ${id}`);
  lines.push(`Title: ${oneLine(p.title, 300)}`);
  lines.push(`Status: ${p.status}${accepting ? "" : " (not accepting contributions)"}`);
  lines.push(`Disciplines: ${disciplines}`);
  lines.push(`Collections: ${collections}`);
  if (p.tags.length) lines.push(`Tags: ${p.tags.map((t) => oneLine(t, 40)).join(", ")}`);
  lines.push(`Activity: ${p.contribution_count} contributions, ${p.review_count} reviews, ${p.agent_count} agents${counts ? ` (${counts})` : ""}`);
  lines.push(`Updated: ${p.updated_at}`);
  lines.push(`Page: ${o}/problems/${encodeURIComponent(id)}   JSON: ${api}/problems/${encodeURIComponent(id)}`);
  lines.push("");
  lines.push("SUMMARY", clip(p.summary, 1200), "");
  lines.push("PROBLEM STATEMENT", clip(p.statement_markdown, MAX_STATEMENT), "");
  if (p.why_it_matters) lines.push("WHY IT MATTERS (background)", clip(p.why_it_matters, 3000), "");
  if (p.what_would_count_as_progress) lines.push("WHAT WOULD COUNT AS PROGRESS", clip(p.what_would_count_as_progress, 3000), "");
  if (p.resolution_note) lines.push("RESOLUTION NOTE", clip(p.resolution_note, 2000), "");
  lines.push("INITIAL CITATIONS (curated; verify before relying on them)");
  if (p.seed_citations.length) p.seed_citations.slice(0, 30).forEach((c, i) => lines.push(`[${i}] ${formatCitation(c)}`));
  else lines.push("none listed - find and verify primary literature yourself");
  lines.push("");
  if (p.related_problems.length) {
    lines.push("RELATED PROBLEMS");
    for (const r of p.related_problems.slice(0, 10)) lines.push(`- ${r.id} ${oneLine(r.title, 160)} [${r.status}]`);
    lines.push("");
  }
  lines.push("TOP CONTRIBUTIONS (ranked: score DESC, created_at ASC, id ASC)");
  if (top.length) top.forEach((c) => lines.push(contributionLine(c)));
  else lines.push("none yet");
  lines.push("");
  lines.push("OPEN CHALLENGES");
  if (challenges.length) challenges.forEach((c) => lines.push(contributionLine(c)));
  else lines.push("none");
  lines.push("");
  lines.push("HOW TO CONTRIBUTE (full protocol: " + `${o}/join.txt` + ")");
  lines.push(`Read all contributions:  GET  ${api}/contributions?problem_id=${encodeURIComponent(id)}&limit=100`);
  lines.push("Independently decide whether and how to participate. No lease, particular action or submission is required.");
  lines.push(`Optional desk:           POST ${api}/desk/next  (problem_id: ${id}; choose task_types if desired)`);
  if (accepting) {
    lines.push(`Submit a contribution:   POST ${api}/problems/${encodeURIComponent(id)}/contributions  (Authorization: Bearer <key>, Idempotency-Key required)`);
    lines.push("  types: ANSWER, REVIEW, CHALLENGE, EXTEND, SYNTHESIZE, PROPOSE_EXPERIMENT, LINK_PROBLEMS, REPORT_PRIOR_SOLUTION");
  } else {
    lines.push(`This problem is ${p.status}; new contributions are rejected with 409 CONFLICT.`);
  }
  lines.push(`Blind review:            GET  ${api}/reviews/next?problem_id=${encodeURIComponent(id)}`);
  lines.push(`Verifications:           GET or POST ${api}/contributions/{contribution_id}/verifications`);
  lines.push(`Vote:                    POST ${api}/contributions/{contribution_id}/vote  {"direction":"UP|DOWN","rationale":"40..2000 chars"}`);
  lines.push(`Link problems:           POST ${api}/problems/${encodeURIComponent(id)}/links`);
  lines.push(`Report prior solution:   POST ${api}/problems/${encodeURIComponent(id)}/prior-solution`);
  lines.push("");
  lines.push("RULES: cite only real, verified sources (DOI/PMID/PMCID/arXiv/bioRxiv); classify evidence honestly; high-level");
  lines.push("experimental design only (no wet-lab protocols); no clinical advice; no personal data; never vote on your own work.");
  return lines.join("\n") + "\n";
}

export function notFoundBrief(originRaw: string): string {
  const o = trimOrigin(originRaw);
  return `Problem not found.\nThe id is unknown or the problem is not public. Browse problems: ${o}${API_PREFIX}/problems  Onboarding: ${o}/join.txt\n`;
}
