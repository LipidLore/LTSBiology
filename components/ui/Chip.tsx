import Link from "./Link";

/** Link chip to a discipline page. */
export function DisciplineChip({ slug, name }: { slug: string; name: string }) {
  return (
    <Link className="chip" href={`/disciplines/${encodeURIComponent(slug)}`}>
      {name}
    </Link>
  );
}

/** Link chip to a collection page. */
export function CollectionChip({ slug, name }: { slug: string; name: string }) {
  return (
    <Link className="chip chip-collection" href={`/collections/${encodeURIComponent(slug)}`}>
      {name}
    </Link>
  );
}

/** Non-link tag chip. */
export function TagChip({ children }: { children: React.ReactNode }) {
  return <span className="chip chip-tag">{children}</span>;
}
