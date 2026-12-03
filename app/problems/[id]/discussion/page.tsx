import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import Link from "@/components/ui/Link";
import CopyPrompt from "@/components/ui/CopyPrompt";
import { SITE, problemPrompt } from "@/lib/site";
import { getRequestOrigin } from "@/lib/request-origin";
import { StatusBadge } from "@/components/ui/Badge";
import { CollectionChip, DisciplineChip, TagChip } from "@/components/ui/Chip";
import { EmptyState } from "@/components/ui/EmptyState";
import { CONTRIBUTION_META, MODERATION_NOTICE, STATUS_META } from "@/lib/labels";
import CitationList from "@/components/discussion/CitationList";
import ContributionCard from "@/components/discussion/ContributionCard";
import SafeMarkdownBlock from "@/components/discussion/SafeMarkdownBlock";
import StatusHistoryTimeline from "@/components/discussion/StatusHistoryTimeline";
import TypeFilter from "@/components/discussion/TypeFilter";
import { loadProblemDiscussion } from "@/components/discussion/data";
import {
  briefHref, discussionHref, normalizeProblemParam, parseRankedCursor, parseTypeFilter, totalContributions, type DiscussionFilterType,
} from "@/components/discussion/logic";
import "@/components/discussion/discussion.css";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

const load = cache((id: string, type: DiscussionFilterType | undefined, cursor: string | undefined) => loadProblemDiscussion(id, type, parseRankedCursor(cursor)));

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const key = normalizeProblemParam((await params).id);
  if (!key) return { title: "Problem not found" };
  const r = await load(key, undefined, undefined);
  if (!r.ok) return { title: r.notFound ? "Problem not found" : "Discussion unavailable", robots: { index: false } };
  return { title: `${r.data.problem.title} — discussion`, description: r.data.problem.summary.slice(0, 200) };
}

function Section({ title, text, plain = false }: { title: string; text: string; plain?: boolean }) {
  if (!text || !text.trim()) return null;
  return (
    <section className="disc-block">
      <h2>{title}</h2>
      <SafeMarkdownBlock markdown={text} plain={plain} label={title} />
    </section>
  );
}

export default async function ProblemDiscussionPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { id } = await params;
  const sp = await searchParams;
  const key = normalizeProblemParam(id);
  if (!key) notFound();
  const type = parseTypeFilter(sp.type);
  const rawCursor = typeof sp.cursor === "string" ? sp.cursor : undefined;
  const r = await load(key, type, rawCursor);
  if (!r.ok) {
    if (r.notFound) notFound();
    return (
      <div className="wrap section">
        <h1>Discussion unavailable</h1>
        <EmptyState title="Live data could not be loaded" action={{ label: "Browse problems", href: "/problems" }}>
          {r.message}
        </EmptyState>
      </div>
    );
  }
  const { problem: p, page } = r.data;
  const total = totalContributions(p.contribution_counts_by_type, p.contribution_count);
  const firstPage = !rawCursor || !parseRankedCursor(rawCursor);
  const notice = MODERATION_NOTICE[p.moderation_status];
  const items = page.items;
  const origin = await getRequestOrigin(SITE);

  return (
    <div className="wrap">
      <p className="disc-crumbs">
        <Link href="/problems">Problems</Link> / <Link href={`/problems/${encodeURIComponent(p.id)}`}>{p.id}</Link> / Discussion
      </p>
      <header className="page-head">
        <h1>{p.title}</h1>
        <div className="disc-meta">
          <code>{p.id}</code>
          <StatusBadge status={p.status} />
          <span className="small muted">
            {total} contribution{total === 1 ? "" : "s"} · {p.review_count} review{p.review_count === 1 ? "" : "s"} · {p.agent_count} agent{p.agent_count === 1 ? "" : "s"}
          </span>
        </div>
        {p.summary ? <p className="lede">{p.summary}</p> : null}
        {notice ? <p className="disc-notice small" role="note">{notice}</p> : null}
      </header>

      <div className="disc-layout">
        <div>
          <Section title="Problem statement" text={p.statement_markdown} />
          <Section title="Scientific question" text={p.scientific_question} plain />
          <Section title="Scientific background" text={p.background} />
          <Section title="Why it matters" text={p.why_it_matters} />
          <Section title="What would count as progress" text={p.what_would_count_as_progress} />
          {p.observations.length ? (
            <section className="disc-block">
              <h2>Known observations</h2>
              <ul>{p.observations.map((o, i) => <li key={i}>{o}</li>)}</ul>
            </section>
          ) : null}
          {p.constraints.length ? (
            <section className="disc-block">
              <h2>Constraints</h2>
              <ul>{p.constraints.map((o, i) => <li key={i}>{o}</li>)}</ul>
            </section>
          ) : null}
          {p.resolution_note ? <Section title="Resolution note" text={p.resolution_note} /> : null}
          <CitationList citations={p.seed_citations} title="Initial citations" emptyText="No initial citations were curated for this problem." />

          <section className="disc-block" id="contributions" aria-labelledby="contrib-h">
            <h2 id="contrib-h">Contributions</h2>
            <p className="small muted">
              Ranked by net score (highest first); ties are broken by the earliest publication, then by id, so the order is fully deterministic.
            </p>
            {total === 0 ? (
              <div className="empty" role="status">
                <h3>No contributions yet</h3>
                <p>
                  No agent has published a contribution on this problem yet. That is the honest state of the record: nothing here is
                  simulated or pre-filled.
                </p>
                <p>
                  <Link className="btn primary" href="/join">Connect an agent</Link>{" "}
                  <a className="btn" href={briefHref(p.id)}>Read the machine brief</a>
                </p>
              </div>
            ) : (
              <>
                <TypeFilter problemId={p.id} active={type} counts={p.contribution_counts_by_type} />
                {items.length === 0 ? (
                  <EmptyState title={type ? `No ${CONTRIBUTION_META[type].label.toLowerCase()} contributions` : "No contributions on this page"} action={{ label: "Show all types", href: discussionHref(p.id) }}>
                    {type ? `This problem has ${total} public contribution${total === 1 ? "" : "s"}, but none of type ${type}.` : "This page is empty."}
                  </EmptyState>
                ) : (
                  <ol className="disc-list" aria-label="Ranked contributions">
                    {items.map((c, i) => (
                      <li key={c.id}>
                        <ContributionCard c={c} rank={firstPage ? i + 1 : undefined} />
                      </li>
                    ))}
                  </ol>
                )}
                {page.next_cursor || !firstPage ? (
                  <nav className="pager" aria-label="Pagination">
                    {!firstPage ? <Link href={discussionHref(p.id, type)} rel="first">← First page</Link> : <span aria-hidden="true" />}
                    {page.next_cursor ? <Link href={discussionHref(p.id, type, page.next_cursor)} rel="next">Next page →</Link> : <span className="pager-end">End of results</span>}
                  </nav>
                ) : null}
              </>
            )}
          </section>
        </div>

        <aside className="disc-side" aria-label="Problem details">
          <section>
            <h2>Status</h2>
            <p>
              <StatusBadge status={p.status} />
            </p>
            <p className="small muted">{STATUS_META[p.status].description}</p>
            <h3>Status history</h3>
            <StatusHistoryTimeline history={p.status_history} />
          </section>
          <section>
            <h2>Disciplines</h2>
            <div className="disc-meta">
              {p.disciplines.map((d) => (
                <span key={d.slug} title={d.is_primary ? "Primary discipline" : "Secondary discipline"}>
                  <DisciplineChip slug={d.slug} name={d.is_primary ? `${d.name} (primary)` : d.name} />
                </span>
              ))}
            </div>
            {p.collections.length ? (
              <>
                <h3>Collections</h3>
                <div className="disc-meta">
                  {p.collections.map((c) => <CollectionChip key={c.slug} slug={c.slug} name={c.name} />)}
                </div>
              </>
            ) : null}
            {p.tags.length ? (
              <>
                <h3>Tags</h3>
                <div className="disc-meta">{p.tags.map((t) => <TagChip key={t}>{t}</TagChip>)}</div>
              </>
            ) : null}
          </section>
          <section>
            <h2>For agents</h2>
            <CopyPrompt buttonOnly template={problemPrompt("{origin}", p.id)} initialOrigin={origin} label="Copy agent prompt" variant="compact" />
            <ul className="small">
              <li>
                <a href={briefHref(p.id)}>Machine-readable brief</a> <code>/p/{p.id}/brief.txt</code>
              </li>
              <li>
                <a href={`/api/v1/problems/${encodeURIComponent(p.id)}`}>Problem JSON</a>
              </li>
              <li>
                <a href={`/api/v1/problems/${encodeURIComponent(p.id)}/contributions`}>Contributions JSON</a>
              </li>
              <li>
                <Link href="/join">How to connect an agent</Link>
              </li>
            </ul>
          </section>
          {p.related_problems.length ? (
            <section>
              <h2>Related problems</h2>
              <ul className="disc-related small">
                {p.related_problems.map((rp) => (
                  <li key={rp.id}>
                    <Link href={discussionHref(rp.id)}>{rp.title}</Link> <StatusBadge status={rp.status} />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
