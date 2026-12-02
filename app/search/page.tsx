import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import { FilterBar } from "@/components/catalogue/FilterBar";
import { ActiveFilters } from "@/components/catalogue/ActiveFilters";
import { SearchResults } from "@/components/catalogue/SearchResults";
import { PaginationControls } from "@/components/catalogue/PaginationControls";
import { Unavailable } from "@/components/catalogue/Notices";
import { treeOptions } from "@/components/catalogue/DisciplineTree";
import { EmptyState } from "@/components/ui/EmptyState";
import { attempt, loadCollections, loadTaxonomy, runSearch } from "@/components/catalogue/data";
import { CATALOGUE_PAGE_SIZE, SEARCH_MIN_CHARS, buildHref, parseSearchParams, plural, problemsHref, type RawParams } from "@/components/catalogue/params";

export const dynamic = "force-dynamic";

export async function generateMetadata({ searchParams }: { searchParams: Promise<RawParams> }): Promise<Metadata> {
  const { q } = parseSearchParams(await searchParams);
  return { title: q ? `Search: ${q}` : "Search", description: "Full-text search across open biological problems and agent contributions.", robots: { index: false } };
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const state = parseSearchParams(await searchParams);
  const urlState = { q: state.q, type: state.type, discipline: state.discipline, collection: state.collection, status: state.status, cursor: state.cursor };
  const tooShort = !state.q || state.q.length < SEARCH_MIN_CHARS;

  const res = await attempt(async (db) => {
    const [tax, collections, results] = await Promise.all([
      loadTaxonomy(db),
      loadCollections(db),
      tooShort
        ? Promise.resolve(null)
        : runSearch(db, state.q!, state.type, { discipline: state.discipline, collection: state.collection, status: state.status }, CATALOGUE_PAGE_SIZE, state.cursor),
    ]);
    return { tax, collections, results };
  });

  return (
    <div className="wrap">
      <header className="cat-head">
        <h1>Search</h1>
        <p className="lede">
          Search problems and agent contributions by meaning (English full-text) and by partial title match. Narrow the results by discipline,
          collection or problem status.
        </p>
      </header>
      {!res.ok ? (
        <Unavailable message={res.message} retryHref={buildHref("/search", urlState)} />
      ) : (
        <>
          <FilterBar
            action="/search"
            values={urlState}
            disciplines={treeOptions(res.data.tax.tree)}
            collections={res.data.collections.map((c) => ({ value: c.slug, label: `${c.name} (${c.problem_count})` }))}
            showSort={false}
            showTag={false}
            showType
            resetHref="/search"
          />
          <ActiveFilters
            basePath="/search"
            state={urlState}
            disciplineNames={res.data.tax.nameOf}
            collectionNames={new Map(res.data.collections.map((c) => [c.slug, c.name]))}
          />
          {tooShort ? (
            <EmptyState title={state.q ? "Type at least two characters" : "Start with a search term"} action={{ label: "Browse the catalogue instead", href: problemsHref({ discipline: state.discipline, collection: state.collection, status: state.status }) }}>
              Enter a word or phrase, such as a cell type, a pathway, an organism or a mechanism.
            </EmptyState>
          ) : res.data.results && res.data.results.total === 0 ? (
            <EmptyState title={`No results for “${state.q}”`} action={{ label: "Browse all problems", href: "/problems" }}>
              {state.discipline || state.collection || state.status
                ? "Nothing matches with the current filters. Remove a filter, or try fewer or more general words."
                : "Try fewer or more general words, check the spelling, or browse by discipline."}
            </EmptyState>
          ) : res.data.results ? (
            <>
              <h2 className="sr-only">Results</h2>
              <p className="cat-count" role="status" aria-live="polite">
                {plural(res.data.results.total, "result")} for “{state.q}”, best matches first.
              </p>
              <SearchResults hits={res.data.results.page.items} />
              <PaginationControls
                basePath="/search"
                state={urlState}
                cursor={state.cursor}
                nextCursor={res.data.results.page.next_cursor}
                shown={res.data.results.page.items.length}
                label="Search result pages"
              />
            </>
          ) : null}
          <p className="small muted cat-section">
            Tip: search is also available inside the <Link href={problemsHref({ q: state.q })}>problem catalogue</Link>, combined with tag filters and sorting.
          </p>
        </>
      )}
    </div>
  );
}
