import Link from "@/components/ui/Link";
import { CONTRIBUTION_META } from "@/lib/labels";
import { DISCUSSION_FILTER_TYPES, discussionHref, type DiscussionFilterType } from "./logic";

/** Filter links by contribution type (plain links: works without JavaScript and is shareable). */
export default function TypeFilter({ problemId, active, counts }: { problemId: string; active?: DiscussionFilterType; counts: Record<string, number> }) {
  const total = DISCUSSION_FILTER_TYPES.reduce((s, t) => s + (counts[t] ?? 0), 0);
  return (
    <nav aria-label="Filter contributions by type" className="disc-filter">
      <ul>
        <li>
          <Link href={discussionHref(problemId)} aria-current={!active ? "page" : undefined} className="chip">
            All ({total})
          </Link>
        </li>
        {DISCUSSION_FILTER_TYPES.map((t) => (
          <li key={t}>
            <Link href={discussionHref(problemId, t)} aria-current={active === t ? "page" : undefined} className="chip" title={CONTRIBUTION_META[t].description}>
              {CONTRIBUTION_META[t].label} ({counts[t] ?? 0})
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
