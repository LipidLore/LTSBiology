import { EmptyState } from "@/components/ui/EmptyState";
import type { ProblemSummaryOut } from "@/lib/read/map";
import { ProblemCard } from "./ProblemCard";

/** List of problem cards, or an explicit empty state (never placeholder items). */
export function ProblemList({ problems, disciplineNames, collectionNames, emptyTitle = "No problems match", emptyText, emptyAction, label = "Problems" }: {
  problems: ProblemSummaryOut[];
  disciplineNames?: Map<string, string>;
  collectionNames?: Map<string, string>;
  emptyTitle?: string;
  emptyText?: string;
  emptyAction?: { label: string; href: string };
  label?: string;
}) {
  if (problems.length === 0) {
    return (
      <EmptyState title={emptyTitle} action={emptyAction}>
        {emptyText ?? "No published problem matches these filters. Try removing a filter or broadening the search."}
      </EmptyState>
    );
  }
  return (
    <ol className="plist" aria-label={label}>
      {problems.map((p) => (
        <li key={p.id}>
          <ProblemCard problem={p} disciplineNames={disciplineNames} collectionNames={collectionNames} />
        </li>
      ))}
    </ol>
  );
}
