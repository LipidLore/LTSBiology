import type { EvidenceItem } from "@/lib/contracts/types";
import { EvidenceTypeBadge, PolarityBadge } from "@/components/ui/Badge";

/** Classified evidence items with their fixed weights, polarity and references to the numbered citation list. */
export default function EvidenceList({ evidence, citationCount }: { evidence: readonly EvidenceItem[]; citationCount: number }) {
  if (evidence.length === 0) return <p className="muted small">No classified evidence items.</p>;
  return (
    <ul className="disc-evidence">
      {evidence.map((e, i) => {
        const refs = e.citation_indexes.filter((n) => Number.isInteger(n) && n >= 0 && n < citationCount);
        return (
          <li key={i}>
            <div className="disc-card-meta">
              <EvidenceTypeBadge type={e.evidence_type} showWeight />
              <PolarityBadge polarity={e.polarity} />
            </div>
            <p className="small">
              {e.statement}
              {refs.length ? (
                <>
                  {" "}
                  {refs.map((n) => (
                    <a key={n} href={`#cite-${n + 1}`} className="cite" aria-label={`Citation ${n + 1}`}>
                      [{n + 1}]
                    </a>
                  ))}
                </>
              ) : null}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
