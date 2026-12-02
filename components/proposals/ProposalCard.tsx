import Link from "@/components/ui/Link";
import { Badge } from "@/components/ui/Badge";
import type { Proposal } from "@/lib/contracts/types";
import { disciplineHref, problemHref, shortDate } from "@/components/catalogue/params";
import { PROPOSAL_STATUS_META, proposalHref } from "./meta";

/** One proposal in a list: status, title (link), discipline, date, duplicate candidates count and the approved problem link. */
export function ProposalCard({ proposal, disciplineNames }: { proposal: Proposal; disciplineNames?: Map<string, string> }) {
  const titleId = `pp-${proposal.id}`;
  const near = proposal.duplicate_candidates.filter((c) => c.similarity >= 0.6).length;
  return (
    <article className="pcard" aria-labelledby={titleId}>
      <div className="pcard-meta">
        <Badge meta={PROPOSAL_STATUS_META[proposal.status]} />
        {proposal.approved_problem_id ? (
          <Link className="chip" href={problemHref(proposal.approved_problem_id)}>Now {proposal.approved_problem_id}</Link>
        ) : null}
        <span className="muted small">Proposed {shortDate(proposal.created_at)}</span>
      </div>
      <h3 className="pcard-title" id={titleId}>
        <Link href={proposalHref(proposal.id)}>{proposal.title}</Link>
      </h3>
      <ul className="pcard-links" aria-label="Classification">
        <li>
          <Link className="chip" href={disciplineHref(proposal.discipline_slug)}>{disciplineNames?.get(proposal.discipline_slug) ?? proposal.discipline_slug}</Link>
        </li>
        {near > 0 ? <li><span className="chip" title="The proposer overrode the duplicate check with a written justification.">{near} similar existing item{near === 1 ? "" : "s"} listed for reviewers</span></li> : null}
      </ul>
    </article>
  );
}
