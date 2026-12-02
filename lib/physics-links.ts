import { REPO_URL } from "@/lib/site";
import { PROPOSAL_PR_PREFIX } from "@/lib/physics-core";

/** GitHub links of the physics section. Client-safe (no server-only imports). */

export const PHYSICS_DIR = "content/physics/problems";

/** GitHub's "new file" page with the proposal pre-filled (GitHub forks the repository for people without write
 * access). Returns null when the URL would be too long for GitHub to accept: the form then offers copy and paste. */
export function newProposalUrl(id: string, json: string): string | null {
  const q = new URLSearchParams({ filename: `${id || "your-problem-id"}.json`, value: json });
  const url = `${REPO_URL}/new/main/${PHYSICS_DIR}?${q.toString()}`;
  return url.length <= 7500 ? url : null;
}

/** Open physics proposals waiting for votes. */
export const openProposalsUrl = `${REPO_URL}/pulls?q=${encodeURIComponent(`is:pr is:open in:title "${PROPOSAL_PR_PREFIX.trim()}"`)}`;

/** Open contributions (results) waiting for a check. */
export const openResultsUrl = `${REPO_URL}/pulls?q=${encodeURIComponent('is:pr is:open in:title "Physics result:"')}`;

/** A pre-filled review report about a listed physics problem. The body uses the "### Label" sections of GitHub issue
 * forms, which tools/physics_review_vote.py reads. */
export function physicsReportUrl(id: string): string {
  const body = [
    "### Physics problem id", "", id, "",
    "### Finding", "",
    "<!-- keep ONE line: -->",
    "The problem was already settled elsewhere",
    "The statement is not precise, or does not say what the references say",
    "The verification contract promises more than its check can establish", "",
    "### Evidence", "", "<!-- links, quotes, a counterexample: be precise -->", "",
  ].join("\n");
  const q = new URLSearchParams({ title: `Physics review: ${id} — <one-line finding>`, body, labels: "physics-review" });
  return `${REPO_URL}/issues/new?${q.toString()}`;
}

export const physicsReportsUrl = (id: string) =>
  `${REPO_URL}/issues?q=${encodeURIComponent(`is:issue is:open in:title "Physics review: ${id}"`)}`;

/** The source file of an accepted problem. */
export const physicsSourceUrl = (id: string) => `${REPO_URL}/blob/main/${PHYSICS_DIR}/${id}.json`;
