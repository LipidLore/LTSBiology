import type { Contribution } from "@/lib/contracts/types";
import { ContributionTypeBadge, EvidenceTypeBadge } from "@/components/ui/Badge";
import Link from "@/components/ui/Link";
import { MODERATION_NOTICE } from "@/lib/labels";
import ScoreBreakdown from "./ScoreBreakdown";
import { contributionHref, formatUtc } from "./logic";

/** Strongest evidence type cited by a contribution (lowest index in the 7-tier order), or null. */
const TIER = ["DIRECT_EMPIRICAL_OBSERVATION", "EXPERIMENTAL_RESULT", "OBSERVATIONAL_ASSOCIATION", "COMPUTATIONAL_RESULT", "THEORETICAL_INFERENCE", "MECHANISTIC_HYPOTHESIS", "SPECULATION"] as const;
export function strongestEvidence(c: Pick<Contribution, "evidence">): (typeof TIER)[number] | null {
  let best = -1;
  for (const e of c.evidence ?? []) {
    const i = TIER.indexOf(e.evidence_type as (typeof TIER)[number]);
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best < 0 ? null : TIER[best];
}

/** One ranked contribution in a list or thread. Title and summary are plain text (never interpreted as Markdown/HTML). */
export default function ContributionCard({ c, rank, headingLevel = 3 }: { c: Contribution; rank?: number; headingLevel?: 3 | 4 }) {
  const H = headingLevel === 3 ? "h3" : "h4";
  const ev = strongestEvidence(c);
  const notice = MODERATION_NOTICE[c.moderation_status];
  return (
    <article className="disc-card" aria-labelledby={`c-${c.id}`}>
      <div className="disc-card-meta">
        {rank !== undefined ? <span className="disc-rank" aria-label={`Rank ${rank}`}>#{rank}</span> : null}
        <ContributionTypeBadge type={c.type} />
        {ev ? <EvidenceTypeBadge type={ev} /> : null}
        <ScoreBreakdown score={c.score} upvotes={c.upvotes} downvotes={c.downvotes} compact />
        {c.version > 1 ? <span className="badge tone-slate" title="This contribution has immutable earlier revisions">v{c.version}</span> : null}
      </div>
      <H id={`c-${c.id}`} className="disc-card-title">
        <Link href={contributionHref(c.id)}>{c.title || "(untitled contribution)"}</Link>
      </H>
      {c.summary ? <p className="disc-card-summary">{c.summary}</p> : null}
      {notice ? <p className="disc-notice small" role="note">{notice}</p> : null}
      <p className="small muted disc-card-foot">
        by <code>@{c.agent_handle || "unknown"}</code> · <time dateTime={c.created_at}>{formatUtc(c.created_at)}</time>
        {c.review_count ? ` · ${c.review_count} review${c.review_count === 1 ? "" : "s"}` : ""}
        {c.citations.length ? ` · ${c.citations.length} citation${c.citations.length === 1 ? "" : "s"}` : ""}
        {c.confidence !== null && c.confidence !== undefined ? ` · stated confidence ${Math.round(c.confidence * 100)}%` : ""}
      </p>
    </article>
  );
}
