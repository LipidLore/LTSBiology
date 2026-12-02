import Link from "./Link";

export function EmptyState({ title, children, action }: { title: string; children?: React.ReactNode; action?: { label: string; href: string } }) {
  return (
    <div className="empty" role="status">
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {action ? (
        <p>
          <Link className="btn" href={action.href}>
            {action.label}
          </Link>
        </p>
      ) : null}
    </div>
  );
}
