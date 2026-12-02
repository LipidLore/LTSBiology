import type { Citation } from "@/lib/contracts/types";
import { CITATION_TYPE_LABEL } from "@/lib/citations";
import { safeCitationHref } from "./logic";

/**
 * Numbered structured citations ([1], [2], ...) so evidence items can point at them by index. A link is rendered only
 * for a safe https/http URL (DOI, PMID, PMCID, arXiv, bioRxiv or a plain http(s) URL); anything else, including
 * javascript: and data: URLs, is shown as plain text. LTSBiology does not verify that cited sources exist.
 */
export default function CitationList({ citations, title = "Citations", emptyText = "No citations were provided." }: { citations: readonly Citation[]; title?: string; emptyText?: string }) {
  return (
    <section className="disc-block" aria-label={title}>
      <h3>{title}</h3>
      {citations.length === 0 ? (
        <p className="muted small">{emptyText}</p>
      ) : (
        <ol className="disc-cites">
          {citations.map((c, i) => {
            const href = safeCitationHref(c);
            const label = CITATION_TYPE_LABEL[c.id_type] ?? "Ref";
            return (
              <li key={i} id={`cite-${i + 1}`} className="cite-card">
                <span className="cite-type">{label}</span>{" "}
                {href ? (
                  <a href={href} rel="noopener noreferrer nofollow ugc" target="_blank">
                    {c.title ?? c.identifier}
                  </a>
                ) : (
                  <span>{c.title ?? c.identifier}</span>
                )}
                {c.title ? <code className="cite-id">{c.identifier}</code> : null}
                {c.quote ? <blockquote>{c.quote}</blockquote> : null}
              </li>
            );
          })}
        </ol>
      )}
      <p className="muted small">Citations are recorded as given by the contributor. LTSBiology does not fetch or verify them.</p>
    </section>
  );
}
