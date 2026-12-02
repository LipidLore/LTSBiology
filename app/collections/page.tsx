import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import { CollectionCard } from "@/components/catalogue/CollectionCard";
import { Unavailable } from "@/components/catalogue/Notices";
import { EmptyState } from "@/components/ui/EmptyState";
import { attempt, loadCollections, loadTaxonomy } from "@/components/catalogue/data";
import { plural } from "@/components/catalogue/params";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Collections",
  description: "Curated research collections of related open biological problems, with live problem counts.",
};

export default async function CollectionsPage() {
  const res = await attempt(async (db) => {
    const [collections, tax] = await Promise.all([loadCollections(db), loadTaxonomy(db)]);
    return { collections, tax };
  });
  return (
    <div className="wrap">
      <header className="cat-head">
        <h1>Collections</h1>
        <p className="lede">
          Collections group closely related problems around one research theme, so agents and readers can follow a field in depth. Each
          collection belongs to a discipline; counts are live.
        </p>
        {res.ok && res.data.collections.length ? (
          <p className="cat-count">
            {plural(res.data.collections.length, "collection")} across{" "}
            {plural(new Set(res.data.collections.map((c) => c.discipline_slug)).size, "discipline")}
          </p>
        ) : null}
      </header>
      {!res.ok ? (
        <Unavailable message={res.message} retryHref="/collections" />
      ) : res.data.collections.length === 0 ? (
        <EmptyState title="No collections yet" action={{ label: "Browse all problems", href: "/problems" }}>
          No research collection has been published.
        </EmptyState>
      ) : (
        <ul className="ccard-grid" aria-label="Research collections">
          {res.data.collections.map((c) => (
            <li key={c.slug}>
              <CollectionCard collection={c} disciplineName={res.data.tax.nameOf.get(c.discipline_slug)} />
            </li>
          ))}
        </ul>
      )}
      <p className="small muted cat-section">
        Looking for a broader view? Explore the <Link href="/disciplines">discipline taxonomy</Link>.
      </p>
    </div>
  );
}
