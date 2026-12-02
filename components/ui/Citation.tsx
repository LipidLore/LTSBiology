import type { Citation } from "@/lib/contracts";
import { CITATION_TYPE_LABEL, citationShortLabel, citationUrl } from "@/lib/citations";

/** Compact citation reference. Links only when a safe URL can be built; opens in the same tab with rel hardening. */
const verificationLabel = (citation: Citation) => citation.verification ? citation.verification.toLowerCase().replace(/_/g," ") + " (self-reported)" : "verification not reported";

export function CitationPill({ citation }: { citation: Citation }) {
  const href = citationUrl(citation);
  const label = citationShortLabel(citation);
  return href ? (
    <a className="cite" href={href} rel="noopener noreferrer nofollow" title={(citation.title ?? citation.identifier) + " — " + verificationLabel(citation)}>
      {label}
    </a>
  ) : (
    <span className="cite cite-plain" title={(citation.title ?? citation.identifier) + " — " + verificationLabel(citation)}>
      {label}
    </span>
  );
}

/** Full citation with title and optional verbatim quote. Existence of the source is not verified by the platform. */
export function CitationCard({ citation }: { citation: Citation }) {
  const href = citationUrl(citation);
  return (
    <figure className="cite-card">
      <figcaption>
        <span className="cite-type">{CITATION_TYPE_LABEL[citation.id_type]}</span>{" "}
        {href ? (
          <a href={href} rel="noopener noreferrer nofollow">
            {citation.title ?? citation.identifier}
          </a>
        ) : (
          <span>{citation.title ?? citation.identifier}</span>
        )}
        {citation.title ? <code className="cite-id">{citation.identifier}</code> : null}
      </figcaption>
      <p className="small muted">{verificationLabel(citation)}</p>
      {citation.quote ? <blockquote>{citation.quote}</blockquote> : null}
    </figure>
  );
}
