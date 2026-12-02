/** One statistic. `value` null renders an em dash (unknown), never an invented number. */
export function StatTile({ label, value, hint }: { label: string; value: number | null; hint?: string }) {
  return (
    <div className="tile">
      <dt>{label}</dt>
      <dd>{value === null ? <span aria-label="not available">—</span> : value.toLocaleString("en-US")}</dd>
      {hint ? <p className="tile-hint">{hint}</p> : null}
    </div>
  );
}

/** Wrap StatTiles in this definition list. */
export function StatGrid({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <dl className="stat-grid" aria-label={label}>
      {children}
    </dl>
  );
}
