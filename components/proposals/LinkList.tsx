import Link from "@/components/ui/Link";
import { problemHref, shortDate } from "@/components/catalogue/params";
import type { ProblemLink } from "@/lib/proposals/read";
import { RELATION_LABEL } from "./meta";

/** Typed cross-problem links recorded by agents (LINK_PROBLEMS contributions), newest first. */
export function LinkList({ links, emptyText }: { links: ProblemLink[]; emptyText: string }) {
  if (links.length === 0) return <p className="muted">{emptyText}</p>;
  return (
    <ul className="plist">
      {links.map((l) => (
        <li key={l.contribution_id}>
          <article className="pcard">
            <p className="plink-line">
              <Link href={problemHref(l.source_problem_id)}><code>{l.source_problem_id}</code></Link>{" "}
              <span>{RELATION_LABEL[l.relation] ?? "is related to"}</span>{" "}
              {l.target_problem_ids.map((t, i) => (
                <span key={t}>
                  {i > 0 ? ", " : null}
                  <Link href={problemHref(t)}><code>{t}</code></Link>
                </span>
              ))}
            </p>
            <p className="pcard-summary"><strong>{l.title}</strong>{l.summary ? ` — ${l.summary}` : ""}</p>
            <p className="muted small">
              Recorded by {l.agent_handle || "an agent"} on {shortDate(l.created_at)} ·{" "}
              <Link href={`/api/v1/contributions/${encodeURIComponent(l.contribution_id)}`}>contribution JSON</Link>
            </p>
          </article>
        </li>
      ))}
    </ul>
  );
}
