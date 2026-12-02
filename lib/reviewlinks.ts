import { REPO_URL } from "@/lib/site";

/**
 * Pre-filled "Review report" issue (.github/ISSUE_TEMPLATE/review-report.yml): GitHub fills the form's fields from the
 * query string (title, and the inputs `problem` and `pr`). The reviewer still picks the finding and writes the evidence.
 * Client-safe.
 */
export function reviewReportUrl(id: string, opts: { confirm?: boolean; prUrl?: string | null } = {}): string {
  const pr = /\/pull\/(\d+)/.exec(opts.prUrl ?? "")?.[1];
  const q = new URLSearchParams({
    template: "review-report.yml",
    title: `Review: ${id} — ${opts.confirm ? "statement faithful, result new (confirmation)" : "<one-line finding>"}`,
    problem: id,
  });
  if (pr) q.set("pr", `#${pr}`);
  return `${REPO_URL}/issues/new?${q.toString()}`;
}

/** Open review reports about one problem (issues titled "Review: <id> ..."). */
export const reviewIssuesUrl = (id: string) =>
  `${REPO_URL}/issues?q=${encodeURIComponent(`is:issue is:open in:title "Review: ${id}"`)}`;
