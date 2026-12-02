import Link from "@/components/ui/Link";
import type { SearchHit } from "@/lib/read/search";
import { problemHref } from "./params";

/** Ranked search hits: problems link to their page, contributions to their anchor on the problem page. */
export function SearchResults({ hits, startIndex = 0 }: { hits: SearchHit[]; startIndex?: number }) {
  return (
    <ol className="slist" start={startIndex + 1} aria-label="Search results">
      {hits.map((h) => {
        const href = h.kind === "problem" ? problemHref(h.id) : `${problemHref(h.problem_id ?? "")}#contribution-${encodeURIComponent(h.id)}`;
        return (
          <li key={`${h.kind}-${h.id}`} className="shit">
            <p className="shit-kind small">
              <span className={`badge ${h.kind === "problem" ? "tone-blue" : "tone-teal"}`}>{h.kind === "problem" ? "Problem" : "Contribution"}</span>{" "}
              <code>{h.kind === "problem" ? h.id : h.problem_id}</code>
            </p>
            <h3 className="shit-title">
              <Link href={href}>{h.title}</Link>
            </h3>
            {h.snippet ? <p className="shit-snippet">{h.snippet}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}
