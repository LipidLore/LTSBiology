import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import { ProblemList } from "@/components/catalogue/ProblemList";
import { PaginationControls } from "@/components/catalogue/PaginationControls";
import { FilterBar } from "@/components/catalogue/FilterBar";
import { ActiveFilters } from "@/components/catalogue/ActiveFilters";
import { Breadcrumbs, Unavailable } from "@/components/catalogue/Notices";
import { attempt, loadCollection, loadCollections, loadProblemsPage, loadTaxonomy } from "@/components/catalogue/data";
import { buildHref, cleanSlug, collectionHref, decodePageCursor, disciplineHref, hasFilters, parseCatalogueParams, plural, problemsHref, sortKeyOf, type RawParams } from "@/components/catalogue/params";
import { treeOptions } from "@/components/catalogue/DisciplineTree";
import { decodeParam } from "@/lib/site";
import { getServiceClient } from "@/lib/db/client";
import { getCollection } from "@/lib/read";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 100;

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<RawParams> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const slug = cleanSlug(decodeParam((await params).slug));
  if (!slug) return { title: "Collection not found" };
  try {
    const c = await getCollection(getServiceClient(), slug);
    return c ? { title: `${c.name} collection`, description: c.description || `Open problems in the ${c.name} collection.` } : { title: "Collection not found" };
  } catch {
    return { title: "Collection" };
  }
}

export default async function CollectionPage({ params, searchParams }: Props) {
  const slug = cleanSlug(decodeParam((await params).slug));
  if (!slug) notFound();
  const state = parseCatalogueParams(await searchParams);
  const sort = sortKeyOf(state.sort);
  const cursor = decodePageCursor(state.cursor, sort);
  const base = collectionHref(slug);
  const urlState = { q: state.q, discipline: state.discipline, status: state.status, tag: state.tag, sort: state.sort, cursor: cursor ? state.cursor : undefined };

  const res = await attempt(async (db) => {
    const c = await loadCollection(db, slug);
    if (!c) return null;
    const [tax, page, all] = await Promise.all([
      loadTaxonomy(db),
      loadProblemsPage(db, { collection: slug, q: state.q, discipline: state.discipline, status: state.status, tag: state.tag }, sort, PAGE_SIZE, cursor),
      loadCollections(db),
    ]);
    return { c, tax, page, all };
  });
  if (res.ok && res.data === null) notFound();
  if (!res.ok || !res.data) {
    return (
      <div className="wrap">
        <Breadcrumbs items={[{ label: "Collections", href: "/collections" }, { label: slug }]} />
        <header className="cat-head"><h1>Collection</h1></header>
        <Unavailable message={res.ok ? "" : res.message} retryHref={base} />
      </div>
    );
  }
  const { c, tax, page, all } = res.data;
  const discName = tax.nameOf.get(c.discipline_slug) ?? c.discipline_slug;
  const filtered = hasFilters({ q: state.q, discipline: state.discipline, status: state.status, tag: state.tag });

  return (
    <div className="wrap">
      <Breadcrumbs items={[{ label: "Collections", href: "/collections" }, { label: c.name }]} />
      <header className="cat-head">
        <h1>{c.name}</h1>
        {c.description ? <p className="lede">{c.description}</p> : null}
        <p className="cat-count">
          {plural(c.problem_count, "published problem")} · part of <Link href={disciplineHref(c.discipline_slug)}>{discName}</Link>
        </p>
      </header>
      <section aria-labelledby="prob-h">
        <h2 id="prob-h" className="sr-only">Problems in this collection</h2>
        <FilterBar
          action={base}
          values={urlState}
          disciplines={treeOptions(tax.tree)}
          collections={[]}
          hide={["collection"]}
          resetHref={base}
        />
        <ActiveFilters basePath={base} state={urlState} disciplineNames={tax.nameOf} />
        <p className="cat-count" role="status">
          {filtered ? `${plural(page.items.length, "problem")} match on this page.` : `Showing ${plural(page.items.length, "problem")}${page.next_cursor ? ", more on the next page" : ""}.`}
        </p>
        <ProblemList
          problems={page.items}
          disciplineNames={tax.nameOf}
          collectionNames={new Map(all.map((x) => [x.slug, x.name]))}
          label={`Problems in the ${c.name} collection`}
          emptyTitle={filtered ? "No problems match these filters" : "This collection is empty"}
          emptyText={filtered ? "Remove a filter to see the whole collection." : "No published problem belongs to this collection yet."}
          emptyAction={filtered ? { label: "Show the whole collection", href: base } : { label: "Browse all problems", href: "/problems" }}
        />
        <PaginationControls basePath={base} state={urlState} cursor={cursor ? state.cursor : undefined} nextCursor={page.next_cursor} shown={page.items.length} />
        <p className="small muted">
          <Link href={problemsHref({ collection: slug })}>Open in the full catalogue</Link> or{" "}
          <Link href={buildHref("/search", {}, { collection: slug })}>search this collection</Link>, including contributions.
        </p>
      </section>
    </div>
  );
}
