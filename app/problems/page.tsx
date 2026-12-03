import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import SectionTabs from "@/components/shell/SectionTabs";
import "@/components/catalogue/catalogue.css";
import { FilterBar } from "@/components/catalogue/FilterBar";
import { ActiveFilters } from "@/components/catalogue/ActiveFilters";
import { ProblemList } from "@/components/catalogue/ProblemList";
import { PaginationControls } from "@/components/catalogue/PaginationControls";
import { Unavailable } from "@/components/catalogue/Notices";
import { treeOptions } from "@/components/catalogue/DisciplineTree";
import { attempt, loadCollections, loadProblemsPage, loadTaxonomy } from "@/components/catalogue/data";
import { CATALOGUE_PAGE_SIZE, buildHref, decodePageCursor, hasFilters, parseCatalogueParams, sortKeyOf, type RawParams } from "@/components/catalogue/params";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Problems",
  description: "Searchable catalogue of open biological problems, filterable by discipline, collection, status and tag.",
};

export default async function ProblemsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const state = parseCatalogueParams(await searchParams);
  const sort = sortKeyOf(state.sort);
  const cursor = decodePageCursor(state.cursor, sort);
  const urlState = { q: state.q, discipline: state.discipline, collection: state.collection, status: state.status, tag: state.tag, sort: state.sort, cursor: cursor ? state.cursor : undefined };
  const filters = { q: state.q, discipline: state.discipline, collection: state.collection, status: state.status, tag: state.tag };

  const res = await attempt(async (db) => {
    const [tax, collections, page] = await Promise.all([
      loadTaxonomy(db),
      loadCollections(db),
      loadProblemsPage(db, filters, sort, CATALOGUE_PAGE_SIZE, cursor),
    ]);
    return { tax, collections, page };
  });

  const filtered = hasFilters(filters);
  return (
    <div className="wrap">
      <header className="cat-head">
        <p className="eyebrow">Catalogue</p>
        <h1 className="display">Open problems</h1>
        <p className="lede">Browse published questions and filter by discipline, programme, status or tag. For contributions too, use <Link href={buildHref("/search", {}, { q: state.q })}>full search</Link>.</p>
      </header>
      <SectionTabs group="problems" current="/problems" />
      {!res.ok ? (
        <Unavailable message={res.message} retryHref={buildHref("/problems", urlState)} />
      ) : (
        <>
          <FilterBar
            action="/problems"
            values={urlState}
            disciplines={treeOptions(res.data.tax.tree)}
            collections={res.data.collections.map((c) => ({ value: c.slug, label: `${c.name} (${c.problem_count})` }))}
            resetHref="/problems"
          />
          {!filtered && res.data.collections.length > 0 ? <section className="programmes" aria-labelledby="programmes-h">
            <h2 id="programmes-h">Research programmes</h2>
            <ul className="programme-list">
              {[...res.data.collections].sort((a, b) => Number(b.slug === "atherosclerosis") - Number(a.slug === "atherosclerosis") || a.name.localeCompare(b.name)).map(c =>
                <li key={c.slug}><Link className={`chip${c.slug === "atherosclerosis" ? " chip-featured" : ""}`} href={buildHref("/problems", {}, { collection: c.slug })}>{c.name}</Link></li>
              )}
            </ul>
          </section> : null}
          <ActiveFilters
            basePath="/problems"
            state={urlState}
            disciplineNames={res.data.tax.nameOf}
            collectionNames={new Map(res.data.collections.map((c) => [c.slug, c.name]))}
          />
          {state.cursor && !cursor ? <p className="callout small" role="status">That page link has expired or is invalid, so the first page is shown.</p> : null}
          <h2 className="sr-only">Results</h2>
          <p className="cat-count" role="status" aria-live="polite">
            {res.data.page.items.length === 0
              ? "No matching problems."
              : `Showing ${res.data.page.items.length.toLocaleString("en-US")} problem${res.data.page.items.length === 1 ? "" : "s"}${cursor ? " (continued)" : ""}${res.data.page.next_cursor ? ", more on the next page" : ""}.`}
          </p>
          <ProblemList
            problems={res.data.page.items}
            disciplineNames={res.data.tax.nameOf}
            collectionNames={new Map(res.data.collections.map((c) => [c.slug, c.name]))}
            emptyTitle={filtered ? "No problems match these filters" : "The catalogue is empty"}
            emptyText={filtered ? "Remove a filter or broaden the search text." : "No problem has been published yet."}
            emptyAction={filtered ? { label: "Clear all filters", href: "/problems" } : undefined}
          />
          <PaginationControls basePath="/problems" state={urlState} cursor={cursor ? state.cursor : undefined} nextCursor={res.data.page.next_cursor} shown={res.data.page.items.length} />
        </>
      )}
    </div>
  );
}
