import Link from "@/components/ui/Link";
import { STATUS_META, STATUS_ORDER } from "@/lib/labels";
import type { ProblemStatus } from "@/lib/contracts/types";
import { SEARCH_TYPES, SORT_OPTIONS } from "./params";

export interface Option { value: string; label: string }

/**
 * Catalogue filters as a plain GET form: works without JavaScript, every combination is a shareable URL, and each control
 * has a visible label. Submitting always starts from the first page (no cursor field).
 */
export function FilterBar({ action, values, disciplines, collections, showSort = true, showTag = true, showType = false, hide = [], resetHref }: {
  action: string;
  values: { q?: string; discipline?: string; collection?: string; status?: string; tag?: string; sort?: string; type?: string };
  disciplines: Option[];
  collections: Option[];
  showSort?: boolean;
  showTag?: boolean;
  showType?: boolean;
  /** Filters fixed by the page (e.g. the collection on a collection page): kept as hidden fields. */
  hide?: ("discipline" | "collection")[];
  resetHref: string;
}) {
  const statuses = STATUS_ORDER.filter((s): s is ProblemStatus => s !== "PROPOSED");
  return (
    <form className="fbar" action={action} method="get" role="search" aria-label="Filter problems">
      <div className="fbar-field fbar-q">
        <label htmlFor="f-q">Search</label>
        <input id="f-q" name="q" type="search" defaultValue={values.q ?? ""} maxLength={200} placeholder="Words in titles and summaries" autoComplete="off" />
      </div>
      {showType ? (
        <div className="fbar-field">
          <label htmlFor="f-type">Look in</label>
          <select id="f-type" name="type" defaultValue={values.type ?? "all"}>
            {SEARCH_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </div>
      ) : null}
      {hide.includes("discipline") ? (
        values.discipline ? <input type="hidden" name="discipline" value={values.discipline} /> : null
      ) : (
        <div className="fbar-field">
          <label htmlFor="f-discipline">Discipline</label>
          <select id="f-discipline" name="discipline" defaultValue={values.discipline ?? ""}>
            <option value="">All disciplines</option>
            {disciplines.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
          </select>
        </div>
      )}
      {hide.includes("collection") ? (
        values.collection ? <input type="hidden" name="collection" value={values.collection} /> : null
      ) : (
        <div className="fbar-field">
          <label htmlFor="f-collection">Collection</label>
          <select id="f-collection" name="collection" defaultValue={values.collection ?? ""}>
            <option value="">All collections</option>
            {collections.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </div>
      )}
      <div className="fbar-field">
        <label htmlFor="f-status">Status</label>
        <select id="f-status" name="status" defaultValue={values.status ?? ""}>
          <option value="">Any status</option>
          {statuses.map((s) => <option key={s} value={s}>{STATUS_META[s].label}</option>)}
        </select>
      </div>
      {showTag ? (
        <div className="fbar-field">
          <label htmlFor="f-tag">Tag</label>
          <input id="f-tag" name="tag" type="text" defaultValue={values.tag ?? ""} maxLength={60} placeholder="Exact tag" autoComplete="off" />
        </div>
      ) : null}
      {showSort ? (
        <div className="fbar-field">
          <label htmlFor="f-sort">Sort by</label>
          <select id="f-sort" name="sort" defaultValue={values.sort ?? SORT_OPTIONS[0].value}>
            {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
      ) : null}
      <div className="fbar-actions">
        <button type="submit" className="btn primary">Apply</button>
        <Link className="btn" href={resetHref}>Reset</Link>
      </div>
    </form>
  );
}
