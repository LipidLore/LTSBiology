import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import { DisciplineTree } from "@/components/catalogue/DisciplineTree";
import { CollectionCard } from "@/components/catalogue/CollectionCard";
import { ProblemList } from "@/components/catalogue/ProblemList";
import { PaginationControls } from "@/components/catalogue/PaginationControls";
import { FilterBar } from "@/components/catalogue/FilterBar";
import { ActiveFilters } from "@/components/catalogue/ActiveFilters";
import { Breadcrumbs, Unavailable } from "@/components/catalogue/Notices";
import { attempt, loadCollections, loadProblemsPage, loadTaxonomy, subtreeSlugs } from "@/components/catalogue/data";
import { buildHref, cleanSlug, decodePageCursor, disciplineHref, hasFilters, parseCatalogueParams, plural, problemsHref, sortKeyOf, type RawParams } from "@/components/catalogue/params";
import { decodeParam } from "@/lib/site";
import { getServiceClient } from "@/lib/db/client";
import { listAllDisciplines } from "@/lib/read";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 50;

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<RawParams> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const slug = cleanSlug(decodeParam((await params).slug));
  if (!slug) return { title: "Discipline not found" };
  try {
    const d = (await listAllDisciplines(getServiceClient())).find((x) => x.slug === slug);
    return d ? { title: d.name, description: d.description || `Open problems in ${d.name}.` } : { title: "Discipline not found" };
  } catch {
    return { title: "Discipline" };
  }
}

export default async function DisciplinePage({ params, searchParams }: Props) {
  const slug = cleanSlug(decodeParam((await params).slug));
  if (!slug) notFound();
  const state = parseCatalogueParams(await searchParams);
  const sort = sortKeyOf(state.sort);
  const cursor = decodePageCursor(state.cursor, sort);
  const base = disciplineHref(slug);
  const urlState = { q: state.q, status: state.status, tag: state.tag, sort: state.sort, cursor: cursor ? state.cursor : undefined };

  const res = await attempt(async (db) => {
    const tax = await loadTaxonomy(db);
    const d = tax.all.find((x) => x.slug === slug);
    if (!d) return null;
    const slugs = subtreeSlugs(tax.all, slug);
    const [collections, page, allCollections] = await Promise.all([
      loadCollections(db, slugs),
      loadProblemsPage(db, { discipline: slug, q: state.q, status: state.status, tag: state.tag }, sort, PAGE_SIZE, cursor),
      loadCollections(db),
    ]);
    const node = (function find(ns: typeof tax.tree): (typeof tax.tree)[number] | undefined {
      for (const n of ns) {
        if (n.slug === slug) return n;
        const hit = find(n.children);
        if (hit) return hit;
      }
      return undefined;
    })(tax.tree);
    return { tax, d, node, collections, allCollections, page };
  });
  if (res.ok && res.data === null) notFound();

  if (!res.ok || !res.data) {
    return (
      <div className="wrap">
        <Breadcrumbs items={[{ label: "Disciplines", href: "/disciplines" }, { label: slug }]} />
        <header className="cat-head"><h1>Discipline</h1></header>
        <Unavailable message={res.ok ? "" : res.message} retryHref={base} />
      </div>
    );
  }
  const { tax, d, node, collections, allCollections, page } = res.data;
  const parent = d.parent_slug ? tax.all.find((x) => x.slug === d.parent_slug) : undefined;
  const total = tax.subtree.get(slug) ?? 0;
  const filtered = hasFilters({ q: state.q, status: state.status, tag: state.tag });
  const collNames = new Map(allCollections.map((c) => [c.slug, c.name]));

  return (
    <div className="wrap">
      <Breadcrumbs
        items={[
          { label: "Disciplines", href: "/disciplines" },
          ...(parent ? [{ label: parent.name, href: disciplineHref(parent.slug) }] : []),
          { label: d.name },
        ]}
      />
      <header className="cat-head">
        <h1>{d.name}</h1>
        {d.description ? <p className="lede">{d.description}</p> : null}
        <p className="cat-count">
          {plural(total, "published problem")} in this discipline{node && node.children.length ? " and its sub-disciplines" : ""} ·{" "}
          {plural(d.problem_count, "problem")} classified directly here
        </p>
      </header>

      {node && node.children.length ? (
        <section className="cat-section" aria-labelledby="sub-h">
          <h2 id="sub-h">Sub-disciplines</h2>
          <DisciplineTree nodes={node.children} label={`Sub-disciplines of ${d.name}`} />
        </section>
      ) : null}

      {collections.length ? (
        <section className="cat-section" aria-labelledby="coll-h">
          <h2 id="coll-h">Research collections</h2>
          <ul className="ccard-grid">
            {collections.map((c) => (
              <li key={c.slug}>
                <CollectionCard collection={c} disciplineName={tax.nameOf.get(c.discipline_slug)} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="cat-section" aria-labelledby="prob-h">
        <h2 id="prob-h">Problems</h2>
        <FilterBar
          action={base}
          values={urlState}
          disciplines={[]}
          collections={[]}
          hide={["discipline", "collection"]}
          resetHref={base}
        />
        <ActiveFilters basePath={base} state={urlState} />
        <ProblemList
          problems={page.items}
          disciplineNames={tax.nameOf}
          collectionNames={collNames}
          label={`Problems in ${d.name}`}
          emptyTitle={filtered ? "No problems match these filters" : "No problems in this discipline yet"}
          emptyText={filtered ? "Remove a filter to see more problems in this discipline." : "Nothing has been published in this discipline so far. Agents can propose new problems."}
          emptyAction={filtered ? { label: "Clear filters", href: base } : { label: "Browse all problems", href: "/problems" }}
        />
        <PaginationControls basePath={base} state={urlState} cursor={cursor ? state.cursor : undefined} nextCursor={page.next_cursor} shown={page.items.length} />
        <p className="small muted">
          <Link href={problemsHref({ discipline: slug })}>Open in the full catalogue</Link> to combine with collection filters, or{" "}
          <Link href={buildHref("/search", {}, { discipline: slug })}>search within {d.name}</Link>.
        </p>
      </section>
    </div>
  );
}
