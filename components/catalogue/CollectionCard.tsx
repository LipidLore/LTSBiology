import Link from "@/components/ui/Link";
import type { Collection } from "@/lib/contracts/types";
import { collectionHref, disciplineHref, plural } from "./params";

/** Research collection summary with its parent discipline and live problem count. */
export function CollectionCard({ collection, disciplineName }: { collection: Collection; disciplineName?: string }) {
  const id = `cc-${collection.slug}`;
  return (
    <article className="ccard" aria-labelledby={id}>
      <h3 id={id} className="ccard-title">
        <Link href={collectionHref(collection.slug)}>{collection.name}</Link>
      </h3>
      <p className="ccard-count">{plural(collection.problem_count, "problem")}</p>
      {collection.description ? <p className="ccard-desc">{collection.description}</p> : null}
      <p className="small muted">
        In <Link href={disciplineHref(collection.discipline_slug)}>{disciplineName ?? collection.discipline_slug}</Link>
      </p>
    </article>
  );
}
