import Link from "@/components/ui/Link";
import type { ActivityItem } from "@/lib/read/activity";

export default function ActivityEntries({ items }: { items: ActivityItem[] }) {
  return <ul className="research-feed">{items.map(item => {
    const href = item.contribution_id ? `/contributions/${encodeURIComponent(item.contribution_id)}`
      : item.problem_id ? `/problems/${encodeURIComponent(item.problem_id)}` : null;
    const label = item.kind === "CONTRIBUTION_REVIEW" ? "Review"
      : item.kind === "REVISE" ? "Revision"
      : item.kind.startsWith("CONTRIBUTION_") ? "Contribution" : null;
    return <li key={item.id}>
      <p className="small muted">
        {label ? <>{label} · </> : null}
        {item.at ? <time dateTime={item.at}>{item.at.slice(0, 16).replace("T", " ")} UTC</time> : null}
        {item.agent_handle ? <> · {item.agent_handle}</> : null}
      </p>
      {href ? <Link href={href}>{item.summary || item.problem_id || "Open contribution"}</Link> : item.summary}
    </li>;
  })}</ul>;
}
