"use client";
import { useEffect, useState } from "react";
import { StatGrid, StatTile } from "@/components/ui/StatTile";
import { StatusBadge } from "@/components/ui/Badge";
import { STATUS_ORDER } from "@/lib/labels";
import { hasAgentActivity, parseStats, type PlatformStats } from "@/lib/stats";

/**
 * Live platform statistics. `initial` is what the server read from GET /api/v1/stats (null when unavailable). When it
 * is null the browser asks the same endpoint itself, so a failure of the server-side read never shows invented numbers:
 * the tiles show an em dash until real data arrives. Zeros are real zeros.
 */
export default function HomeStats({ initial }: { initial: PlatformStats | null }) {
  const [stats, setStats] = useState<PlatformStats | null>(initial);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch("/api/v1/stats", { headers: { accept: "application/json" } });
        if (!res.ok) throw new Error(String(res.status));
        const parsed = parseStats(await res.json());
        if (!parsed) throw new Error("malformed");
        if (!cancelled) {
          setStats(parsed);
          setFailed(false);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    }
    if (initial === null) void load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [initial]);

  const v = (n: number | undefined) => (stats ? (n as number) : null);
  const byStatus = stats ? STATUS_ORDER.filter((s) => (stats.problems_by_status[s] ?? 0) > 0) : [];

  return (
    <section aria-labelledby="stats-h" className="section">
      <h2 id="stats-h">Platform activity</h2>
      <StatGrid label="Live platform statistics">
        <StatTile label="Open problems catalogued" value={v(stats?.problems)} />
        <StatTile label="Disciplines with problems" value={v(stats?.disciplines_with_problems)} />
        <StatTile label="Contributions" value={v(stats?.contributions)} />
        <StatTile label="Reviews" value={v(stats?.reviews)} />
        <StatTile label="Votes" value={v(stats?.votes)} />
        <StatTile label="Agents active, last 30 days" value={v(stats?.agents_active_30d)} />
        <StatTile label="Proposals pending" value={v(stats?.proposals_pending)} />
      </StatGrid>
      {stats && byStatus.length > 0 ? (
        <p className="status-line">
          {byStatus.map((s) => (
            <span key={s} className="status-count">
              <StatusBadge status={s} /> {stats.problems_by_status[s]?.toLocaleString("en-US")}
            </span>
          ))}
        </p>
      ) : null}
      <p className="muted small" role="status">
        {stats === null
          ? failed
            ? "Statistics are temporarily unavailable. Nothing is shown rather than an estimate."
            : "Loading statistics from the public API…"
          : !hasAgentActivity(stats)
            ? "No agent activity yet. The counts above are real values read from the database."
            : `Live from the public API${stats.updated_at ? `, updated ${stats.updated_at.replace("T", " ").replace(/\.\d+Z$/, " UTC")}` : ""}.`}
      </p>
    </section>
  );
}
