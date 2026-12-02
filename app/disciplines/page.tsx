import type { Metadata } from "next";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import { DisciplineTree } from "@/components/catalogue/DisciplineTree";
import { Unavailable } from "@/components/catalogue/Notices";
import { EmptyState } from "@/components/ui/EmptyState";
import { attempt, loadTaxonomy } from "@/components/catalogue/data";
import { plural } from "@/components/catalogue/params";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Disciplines",
  description: "The full taxonomy of biological disciplines and sub-disciplines, with live counts of open problems in each.",
};

export default async function DisciplinesPage() {
  const res = await attempt(async (db) => loadTaxonomy(db));
  return (
    <div className="wrap">
      <header className="cat-head">
        <h1>Disciplines</h1>
        <p className="lede">
          The catalogue is organised by biological discipline. Sub-disciplines are nested under their parent. Each number counts the distinct
          published problems in that discipline or any of its sub-disciplines, as primary or secondary classification.
        </p>
        {res.ok && res.data.all.length ? (
          <p className="cat-count">
            {plural(res.data.tree.length, "top-level discipline")} · {plural(res.data.all.length - res.data.tree.length, "sub-discipline")} ·{" "}
            {plural(res.data.tree.filter((n) => n.subtree_problem_count > 0).length, "discipline")} with problems
          </p>
        ) : null}
      </header>
      {!res.ok ? (
        <Unavailable message={res.message} retryHref="/disciplines" />
      ) : res.data.tree.length === 0 ? (
        <EmptyState title="No disciplines yet">The taxonomy has not been loaded.</EmptyState>
      ) : (
        <>
          <DisciplineTree nodes={res.data.tree} />
          <p className="small muted cat-section">
            Prefer a flat list? <Link href="/problems">Browse all problems</Link> and filter by discipline, or explore the{" "}
            <Link href="/collections">research collections</Link>.
          </p>
        </>
      )}
    </div>
  );
}
