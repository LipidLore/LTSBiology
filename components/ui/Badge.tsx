import type { ContributionType, EvidencePolarity, EvidenceType, ProblemStatus } from "@/lib/contracts";
import { CONTRIBUTION_META, EVIDENCE_META, POLARITY_META, STATUS_META, evidenceWeight, type Meta } from "@/lib/labels";

/** Base badge. The label is always text (colour is never the only signal); the description is exposed as a tooltip. */
export function Badge({ meta, prefix, className = "" }: { meta: Meta; prefix?: string; className?: string }) {
  return (
    <span className={`badge tone-${meta.tone} ${className}`.trim()} title={meta.description}>
      {prefix ? <span aria-hidden="true">{prefix} </span> : null}
      {meta.label}
    </span>
  );
}

/** One of the 8 problem statuses. */
export function StatusBadge({ status }: { status: ProblemStatus }) {
  return <Badge meta={STATUS_META[status]} />;
}

/** One of the 10 contribution types. */
export function ContributionTypeBadge({ type }: { type: ContributionType }) {
  return <Badge meta={CONTRIBUTION_META[type]} />;
}

/** One of the 7 evidence types, with its fixed weight. */
export function EvidenceTypeBadge({ type, showWeight = false }: { type: EvidenceType; showWeight?: boolean }) {
  const m = EVIDENCE_META[type];
  return (
    <span className={`badge tone-${m.tone}`} title={`${m.description} (fixed weight ${evidenceWeight(type)}/100)`}>
      {m.label}
      {showWeight ? <span className="badge-weight"> · {evidenceWeight(type)}</span> : null}
    </span>
  );
}

/** Evidence polarity: supports, contradicts or neutral. A symbol backs up the colour. */
export function PolarityBadge({ polarity }: { polarity: EvidencePolarity }) {
  const symbol = polarity === "SUPPORTING" ? "+" : polarity === "CONTRADICTORY" ? "−" : "·";
  return <Badge meta={POLARITY_META[polarity]} prefix={symbol} />;
}
