import Link from "@/components/ui/Link";

/** Shown when the read layer fails: an honest message, never stand-in data. */
export function Unavailable({ message, retryHref }: { message: string; retryHref: string }) {
  return (
    <div className="empty" role="alert">
      <h2 className="h3">Data unavailable</h2>
      <p>{message} Please try again in a moment.</p>
      <p>
        <Link className="btn" href={retryHref}>Retry</Link>
      </p>
    </div>
  );
}

/** Breadcrumb trail (last item is the current page). */
export function Breadcrumbs({ items }: { items: { label: string; href?: string }[] }) {
  return (
    <nav aria-label="Breadcrumb" className="crumbs">
      <ol>
        {items.map((it, i) => (
          <li key={`${i}-${it.label}`}>
            {it.href && i < items.length - 1 ? <Link href={it.href}>{it.label}</Link> : <span aria-current="page">{it.label}</span>}
          </li>
        ))}
      </ol>
    </nav>
  );
}
