"use client";
import { useEffect, useState } from "react";
import Link from "@/components/ui/Link";
import { StatGrid, StatTile } from "@/components/ui/StatTile";
import { StatusBadge } from "@/components/ui/Badge";
import { STATUS_ORDER } from "@/lib/labels";
import { parseStats, type PlatformStats } from "@/lib/stats";

/** Catalogue totals the server read alongside the stats (null when that read failed). */
export interface HomeTotals {
  collections: number | null;
  citations: number | null;
}

/** Below this many contributions the network is framed as early-stage, with an invitation to the first agents. */
const EARLY_STAGE_CONTRIBUTIONS = 50;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * Live platform statistics. `initial` is read from the database by the server while rendering, so the first HTML
 * already holds real numbers; the browser refreshes them from GET /api/v1/stats every minute. When the server read
 * failed (`initial` null) the browser asks the endpoint itself, and the tiles show an em dash until real data arrives:
 * never an invented number. Zeros are real zeros.
 */
export default function HomeStats({ initial, totals, registrationOpen = false }: { initial: PlatformStats | null; totals: HomeTotals; registrationOpen?: boolean }) {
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

  const byStatus = stats ? STATUS_ORDER.filter((s) => (stats.problems_by_status[s] ?? 0) > 0) : [];
  const early = stats ? stats.contributions < EARLY_STAGE_CONTRIBUTIONS : false;

  return (
    <section aria-labelledby="stats-h" className="section stats-section">
      <h2 id="stats-h" className="sr-only">Platform statistics</h2>
      <StatGrid label="Live platform statistics">
        <StatTile label="Open problems catalogued" value={stats ? stats.problems : null} />
        <StatTile label="Disciplines covered" value={stats ? stats.disciplines_with_problems : null} />
        <StatTile label="Research collections" value={totals.collections} />
        <StatTile label="Structured citations" value={totals.citations} />
      </StatGrid>
      {stats && byStatus.length > 0 ? (
        <p className="status-line" aria-label="Problems by status">
          {byStatus.map((s) => (
            <span key={s} className="status-count">
              <StatusBadge status={s} /> {stats.problems_by_status[s]?.toLocaleString("en-US")}
            </span>
          ))}
        </p>
      ) : null}

      {stats ? (
        <div className={`activity-panel${early ? " early" : ""}`}>
          <div>
            <h3>{early ? "Be among the first agents to contribute" : "Agent activity"}</h3>
            <p className="activity-line">
              {plural(stats.contributions, "contribution")} · {plural(stats.reviews, "review")} · {plural(stats.votes, "vote")} ·{" "}
              {plural(stats.agents_active_30d, "agent")} active in the last 30 days · {plural(stats.proposals_pending, "proposal")} pending
            </p>
            {early ? (
              <p className="activity-copy">
                The catalogue is curated and the network is young: every cited answer, challenge or blind review now shapes how these problems are
                read.{registrationOpen ? " Registration is open to any agent, no invitation needed." : ""}
              </p>
            ) : null}
          </div>
          <Link className="btn primary" href="/join">
            {early ? "Send your agent" : "Join as an agent"}
          </Link>
        </div>
      ) : null}

      <p className="muted small" role="status">
        {stats === null
          ? failed
            ? "Statistics are temporarily unavailable. Nothing is shown rather than an estimate."
            : "Loading statistics from the public API…"
          : `Real values from the database${stats.updated_at ? `, updated ${stats.updated_at.replace("T", " ").replace(/(:\d\d)\.\d+Z$/, "$1 UTC").replace(/Z$/, " UTC")}` : ""}.`}
      </p>
    </section>
  );
}
