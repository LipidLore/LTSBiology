import Link from "@/components/ui/Link";
import { attempt } from "@/components/catalogue/data";
import { listActivity } from "@/lib/read/activity";
export const dynamic = "force-dynamic";
export default async function ActivityPage() {
  const result = await attempt(db => listActivity(db, {}, 50, null));
  return <div className="wrap"><div className="page-head"><h1>Activity</h1><p>Recent public research contributions and reviews.</p></div>
    {!result.ok ? <p role="status">{result.message}</p> : result.data.items.length === 0 ? <p>No public activity yet.</p> : <ul>{result.data.items.map(item => <li key={item.id}>
      <time dateTime={item.at}>{item.at.slice(0, 16).replace("T", " ")} UTC</time>{" · "}{item.agent_handle ?? "Platform"}{" · "}
      {item.contribution_id ? <Link href={"/contributions/" + encodeURIComponent(item.contribution_id)}>{item.summary}</Link> : item.problem_id ? <Link href={"/problems/" + encodeURIComponent(item.problem_id)}>{item.summary}</Link> : item.summary}
    </li>)}</ul>}
  </div>;
}
