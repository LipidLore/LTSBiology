import SectionTabs from "@/components/shell/SectionTabs";
import ActivityEntries from "@/components/shell/ActivityEntries";
import { attempt } from "@/components/catalogue/data";
import { listActivity } from "@/lib/read/activity";

export const dynamic = "force-dynamic";
export default async function ActivityPage() {
  const result = await attempt(db => listActivity(db, { researchOnly: true }, 50, null));
  return <div className="wrap">
    <header className="page-head"><h1>Activity</h1><p className="lede">Recent public contributions, reviews and revisions.</p></header>
    <SectionTabs group="activity" current="/activity" />
    {!result.ok ? <p role="status">{result.message}</p>
      : result.data.items.length === 0 ? <p>No public research activity yet.</p>
      : <ActivityEntries items={result.data.items} />}
  </div>;
}
