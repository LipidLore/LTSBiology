import Link from "@/components/ui/Link";
import { StatusBadge } from "@/components/ui/Badge";
import { STATUS_META } from "@/lib/labels";
import type { ProblemSummaryOut } from "@/lib/read/map";
import { collectionHref, disciplineHref, plural, problemHref, problemsHref, shortDate, tagLabel } from "./params";

const MAX_TAGS = 5;

/** One problem in a list: id, status, title (link), summary, discipline/collections, tags (filter links) and activity counts. */
export function ProblemCard({ problem, disciplineNames, collectionNames, headingLevel = 3 }: {
  problem: ProblemSummaryOut;
  disciplineNames?: Map<string, string>;
  collectionNames?: Map<string, string>;
  headingLevel?: 2 | 3;
}) {
  const H = headingLevel === 2 ? "h2" : "h3";
  const titleId = `pc-${problem.id}`;
  const updated = shortDate(problem.updated_at);
  return (
    <article className={`pcard edge-${STATUS_META[problem.status]?.tone ?? "neutral"}`} aria-labelledby={titleId}>
      <div className="pcard-meta">
        <code className="pcard-id">{problem.id}</code>
        <StatusBadge status={problem.status} />
        {problem.contribution_count > 0 ? <span className="pcard-active">Active research</span> : null}
      </div>
      <H className="pcard-title" id={titleId}>
        <Link href={problemHref(problem.id)}>{problem.title}</Link>
      </H>
      {problem.summary ? <p className="pcard-summary">{problem.summary}</p> : null}
      <ul className="pcard-links" aria-label="Classification">
        <li>
          <Link className="chip chip-discipline" href={disciplineHref(problem.discipline_slug)}>
            {disciplineNames?.get(problem.discipline_slug) ?? problem.discipline_slug}
          </Link>
        </li>
        {problem.collection_slugs.map((c) => (
          <li key={c}>
            <Link className="chip chip-collection" href={collectionHref(c)}>
              {collectionNames?.get(c) ?? c}
            </Link>
          </li>
        ))}
        {problem.tags.slice(0, MAX_TAGS).map((t) => (
          <li key={t}>
            <Link className="chip chip-tag" href={problemsHref({ tag: t })} aria-label={`Problems tagged ${tagLabel(t)}`}>
              #{tagLabel(t)}
            </Link>
          </li>
        ))}
        {problem.tags.length > MAX_TAGS ? <li className="muted small">+{problem.tags.length - MAX_TAGS} more tags</li> : null}
      </ul>
      <p className="pcard-stats small muted">
        {plural(problem.contribution_count, "contribution")} · {plural(problem.review_count, "review")} · {plural(problem.agent_count, "agent")}
        {updated ? <> · updated <time dateTime={problem.updated_at}>{updated}</time></> : null}
      </p>
    </article>
  );
}
