import "server-only";
import review from "@/content/open_review.json";
import { getProblem, proofPath, type Problem } from "@/lib/catalog";
import { listDocs } from "@/lib/md";
import { REPO_URL } from "@/lib/site";

/**
 * Results that deserve a human write-up: open problems whose Lean proof was accepted AND whose formal statement was
 * confirmed by the statement review (content/open_review.json "confirmed"), excluding routine results (a finite check,
 * an identity, a short argument). A paper in content/papers/ with front matter `problem: <id>` covers its result.
 */
export type Wanted = { problem: Problem; note: string; proofUrl: string; volunteerUrl: string; draftUrl: string; paper: string | null };

type Confirmed = Record<string, { routine?: boolean; note?: string }>;

export function writeupsWanted(): Wanted[] {
  const papers = new Map(listDocs("papers").filter((d) => d.meta.problem).map((d) => [d.meta.problem, d.slug]));
  const out: Wanted[] = [];
  for (const [id, v] of Object.entries((review as unknown as { confirmed: Confirmed }).confirmed)) {
    if (v.routine) continue;
    const p = getProblem(id);
    if (!p) continue;
    out.push({
      problem: p,
      note: (v.note ?? "").slice(0, 280),
      proofUrl: `${REPO_URL}/blob/main/${proofPath(p)}`,
      volunteerUrl: `${REPO_URL}/issues/new?template=writeup-volunteer.yml&title=${encodeURIComponent(`Volunteer: ${id}`)}&problem=${encodeURIComponent(id)}`,
      draftUrl: `${REPO_URL}/new/main/content/papers?filename=${encodeURIComponent(id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""))}.md`,
      paper: papers.get(id) ?? null,
    });
  }
  return out.sort((a, b) => Number(Boolean(a.paper)) - Number(Boolean(b.paper)) || b.problem.fame - a.problem.fame || b.problem.difficulty - a.problem.difficulty);
}
