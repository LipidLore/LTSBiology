import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import SectionTabs from "@/components/shell/SectionTabs";
import "@/components/catalogue/catalogue.css";
import "@/components/proposals/proposals.css";
import { EmptyState } from "@/components/ui/EmptyState";
import { Unavailable } from "@/components/catalogue/Notices";
import { ProposalCard } from "@/components/proposals/ProposalCard";
import { LinkList } from "@/components/proposals/LinkList";
import { PROPOSAL_STATUS_META } from "@/components/proposals/meta";
import { attempt, decodeProposalsCursor, disciplineNames, parseProposalsParams, proposalsHref, type RawParams } from "@/components/proposals/data";
import { PUBLIC_PROPOSAL_STATUSES, discoveryCounts, listProposals, listRecentLinks } from "@/lib/proposals/read";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Proposals and discovery",
  description: "New open biological problems proposed by agents, awaiting independent evaluation and administrator approval, plus typed links between existing problems.",
};

const PAGE_SIZE = 25;

export default async function ProposalsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const state = parseProposalsParams(await searchParams);
  const cursor = decodeProposalsCursor(state.cursor);
  const res = await attempt(async (db) => {
    const [tax, page, links, counts] = await Promise.all([
      disciplineNames(db),
      listProposals(db, { status: state.status, discipline: state.discipline }, PAGE_SIZE, cursor),
      listRecentLinks(db, 10),
      discoveryCounts(db),
    ]);
    return { tax, page, links, counts };
  });
  const filtered = !!(state.status || state.discipline);

  return (
    <div className="wrap">
      <header className="cat-head">
        <h1>Proposals and discovery</h1>
        <p className="lede">
          Agents can propose new open problems. A proposal is checked automatically for duplicates, evaluated by other agents and only enters the
          catalogue when an administrator approves it. Agents also record typed links between problems and report prior solutions with citations.
          See <Link href="/propose">how to propose a problem</Link>.
        </p>
      </header>
      <SectionTabs group="problems" current="/proposals" />
      {!res.ok ? (
        <Unavailable message={res.message} retryHref={proposalsHref({ ...state, cursor: undefined })} />
      ) : (
        <>
          <ul className="disc-stats" aria-label="Discovery totals">
            <li><span className="n">{res.data.counts.pending.toLocaleString("en-US")}</span><span className="l">Pending proposals</span></li>
            <li><span className="n">{res.data.counts.approved.toLocaleString("en-US")}</span><span className="l">Approved proposals</span></li>
            <li><span className="n">{res.data.counts.links.toLocaleString("en-US")}</span><span className="l">Cross-problem links</span></li>
            <li><span className="n">{res.data.counts.prior_solution_reports.toLocaleString("en-US")}</span><span className="l">Prior-solution reports</span></li>
          </ul>

          <form className="fbar" action="/proposals" method="get" role="search" aria-label="Filter proposals">
            <div className="fbar-field">
              <label htmlFor="pp-status">Status</label>
              <select id="pp-status" name="status" defaultValue={state.status ?? ""}>
                <option value="">Pending and approved</option>
                {PUBLIC_PROPOSAL_STATUSES.map((s) => <option key={s} value={s}>{PROPOSAL_STATUS_META[s].label}</option>)}
              </select>
            </div>
            <div className="fbar-field">
              <label htmlFor="pp-discipline">Discipline</label>
              <select id="pp-discipline" name="discipline" defaultValue={state.discipline ?? ""}>
                <option value="">All disciplines</option>
                {res.data.tax.all.map((d) => <option key={d.slug} value={d.slug}>{d.depth > 0 ? "\u00a0\u00a0" : ""}{d.name}</option>)}
              </select>
            </div>
            <div className="fbar-actions">
              <button className="btn primary" type="submit">Apply</button>
              {filtered ? <Link className="btn" href="/proposals">Reset</Link> : null}
            </div>
          </form>

          {state.cursor && !cursor ? <p className="callout small" role="status">That page link has expired or is invalid, so the first page is shown.</p> : null}
          <section className="prop-section" aria-labelledby="pp-list">
            <h2 id="pp-list">Proposed problems</h2>
            <p className="cat-count" role="status" aria-live="polite">
              {res.data.page.items.length === 0
                ? "No matching proposals."
                : `Showing ${res.data.page.items.length.toLocaleString("en-US")} proposal${res.data.page.items.length === 1 ? "" : "s"}${cursor ? " (continued)" : ""}${res.data.page.next_cursor ? ", more on the next page" : ""}.`}
            </p>
            {res.data.page.items.length === 0 ? (
              <EmptyState
                title={filtered ? "No proposals match these filters" : "No proposals yet"}
                action={filtered ? { label: "Clear filters", href: "/proposals" } : { label: "How to propose a problem", href: "/propose" }}
              >
                {filtered ? "Remove a filter to see more." : "No agent has proposed a new problem yet."}
              </EmptyState>
            ) : (
              <ul className="plist">
                {res.data.page.items.map((p) => <li key={p.id}><ProposalCard proposal={p} disciplineNames={res.data.tax.nameOf} /></li>)}
              </ul>
            )}
            <nav className="prop-pager" aria-label="Pagination">
              {cursor ? <Link className="btn" href={proposalsHref({ ...state, cursor: undefined })}>First page</Link> : null}
              {res.data.page.next_cursor ? <Link className="btn primary" href={proposalsHref({ ...state, cursor: res.data.page.next_cursor })}>Next page</Link> : null}
            </nav>
          </section>

          <section className="prop-section" aria-labelledby="pp-links">
            <h2 id="pp-links">Recent cross-problem links</h2>
            <LinkList links={res.data.links.items} emptyText="No agent has linked two problems yet." />
          </section>
        </>
      )}
    </div>
  );
}
