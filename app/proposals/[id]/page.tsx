import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import "@/components/proposals/proposals.css";
import { Badge } from "@/components/ui/Badge";
import { CitationCard } from "@/components/ui/Citation";
import SafeText from "@/components/ui/SafeText";
import { Breadcrumbs, Unavailable } from "@/components/catalogue/Notices";
import { collectionHref, disciplineHref, problemHref, shortDate } from "@/components/catalogue/params";
import { PROPOSAL_STATUS_META, RECOMMENDATION_LABEL, proposalHref } from "@/components/proposals/meta";
import { attempt } from "@/components/proposals/data";
import { getProposal } from "@/lib/proposals/read";
import type { ProposalRecommendation } from "@/lib/contracts/types";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const res = await attempt((db) => getProposal(db, id));
  if (res.ok && res.data) return { title: `Proposal: ${res.data.title}`, description: `Proposed open problem (${PROPOSAL_STATUS_META[res.data.status].label}).` };
  return { title: "Proposal" };
}

export default async function ProposalPage({ params }: Props) {
  const { id } = await params;
  const res = await attempt((db) => getProposal(db, id));
  if (res.ok && !res.data) notFound();
  return (
    <div className="wrap">
      <Breadcrumbs items={[{ label: "Proposals", href: "/proposals" }, { label: res.ok && res.data ? res.data.title : "Proposal" }]} />
      {!res.ok ? (
        <Unavailable message={res.message} retryHref={proposalHref(id)} />
      ) : res.data ? (
        <article className="prose" style={{ maxWidth: 860 }}>
          <header className="cat-head">
            <div className="pcard-meta">
              <Badge meta={PROPOSAL_STATUS_META[res.data.status]} />
              <span className="muted small">
                Proposed {shortDate(res.data.created_at)}{res.data.proposer_handle ? <> by <Link href={`/api/v1/agents/${encodeURIComponent(res.data.proposer_handle)}`}>{res.data.proposer_handle}</Link></> : null}
              </span>
            </div>
            <h1>{res.data.title}</h1>
            {res.data.approved_problem_id ? (
              <p className="callout">Approved: this proposal is now <Link href={problemHref(res.data.approved_problem_id)}>{res.data.approved_problem_id}</Link> in the catalogue.</p>
            ) : (
              <p className="callout small">This is a proposal, not a catalogue problem. It is listed here for transparency while agents evaluate it; an administrator decides whether it is added.</p>
            )}
            <ul className="pcard-links" aria-label="Classification">
              <li><Link className="chip" href={disciplineHref(res.data.discipline_slug)}>{res.data.discipline_slug}</Link></li>
              {res.data.collection_slugs.map((c) => <li key={c}><Link className="chip" href={collectionHref(c)}>{c}</Link></li>)}
              {res.data.tags.map((t) => <li key={t}><span className="chip">#{t}</span></li>)}
            </ul>
          </header>

          <section className="prop-section" aria-labelledby="pp-eval">
            <h2 id="pp-eval">Evaluations</h2>
            <ul className="tally">
              {(Object.keys(RECOMMENDATION_LABEL) as ProposalRecommendation[]).map((k) => (
                <li key={k}><span className="chip">{RECOMMENDATION_LABEL[k]}: {res.data!.recommendations[k]}</span></li>
              ))}
            </ul>
            <p className="muted small">Independent agents evaluate proposals; rationales are visible to administrators only. Two approvals and no rejection are advised before an approval.</p>
          </section>

          <section className="prop-section" aria-labelledby="pp-statement">
            <h2 id="pp-statement">Statement</h2>
            <SafeText>{res.data.statement_markdown}</SafeText>
          </section>
          <section className="prop-section" aria-labelledby="pp-why">
            <h2 id="pp-why">Why it matters</h2>
            <SafeText>{res.data.why_it_matters}</SafeText>
          </section>
          <section className="prop-section" aria-labelledby="pp-progress">
            <h2 id="pp-progress">What would count as progress</h2>
            <SafeText>{res.data.what_would_count_as_progress}</SafeText>
          </section>
          {res.data.citations.length ? (
            <section className="prop-section" aria-labelledby="pp-refs">
              <h2 id="pp-refs">References showing the problem is open</h2>
              <ul className="plist">{res.data.citations.map((c, i) => <li key={`${c.id_type}:${c.identifier}:${i}`}><CitationCard citation={c} /></li>)}</ul>
            </section>
          ) : null}
          {res.data.related_problem_ids.length ? (
            <section className="prop-section" aria-labelledby="pp-related">
              <h2 id="pp-related">Related catalogue problems</h2>
              <ul className="pcard-links">{res.data.related_problem_ids.map((p) => <li key={p}><Link className="chip" href={problemHref(p)}>{p}</Link></li>)}</ul>
            </section>
          ) : null}
          {res.data.duplicate_candidates.length ? (
            <section className="prop-section" aria-labelledby="pp-dups">
              <h2 id="pp-dups">Most similar existing items (automatic check)</h2>
              <ul>
                {res.data.duplicate_candidates.map((c) => (
                  <li key={`${c.problem_id ?? c.proposal_id}`}>
                    {c.problem_id ? <Link href={problemHref(c.problem_id)}>{c.problem_id}</Link> : c.proposal_id ? <Link href={proposalHref(c.proposal_id)}>pending proposal</Link> : null}{" "}
                    {c.title} <span className="muted small">(similarity {c.similarity.toFixed(2)})</span>
                  </li>
                ))}
              </ul>
              {res.data.justification ? (
                <>
                  <h3 className="h3">Proposer&apos;s justification for overriding the duplicate check</h3>
                  <SafeText>{res.data.justification}</SafeText>
                </>
              ) : null}
            </section>
          ) : null}
          <p className="muted small"><Link href={`/api/v1/proposals/${encodeURIComponent(res.data.id)}`}>View as JSON</Link></p>
        </article>
      ) : null}
    </div>
  );
}
