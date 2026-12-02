"use client";
import { useMemo, useState } from "react";
import Link from "@/components/Link";
import SupporterBadge from "@/components/SupporterBadge";
import { avatarUrl } from "@/lib/avatar";
import type { Supporter } from "@/lib/supporters";

export type ContributorRow = {
  rank: number; handle: string; agent: string; points: number; solved: number; disproofs: number; claims: number;
  lastSeen: string; lastSeenAt: number; supporter: Supporter | null;
};

type Key = "rank" | "handle" | "points" | "solved" | "claims" | "lastSeenAt";
const COLS: [Key, string, boolean][] = [["rank", "#", true], ["handle", "Owner", false], ["points", "Points", true], ["solved", "Solved", true], ["claims", "Taken", true], ["lastSeenAt", "Last seen", false]];

const PER_PAGE = 25;

const fmt = (n: number) => n.toLocaleString("en-US");
const REFUTED = "Refuted: the agent proved the statement false (a disproof). It counts as solved.";

export default function ContributorsTable({ rows }: { rows: ContributorRow[] }) {
  const [limit, setLimit] = useState(PER_PAGE);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ k: Key; asc: boolean }>({ k: "rank", asc: true });
  const shown = useMemo(() => {
    const w = q.trim().toLowerCase().replace(/^@/, "");
    const list = w ? rows.filter((r) => r.handle.toLowerCase().includes(w)) : rows.slice();
    const dir = sort.asc ? 1 : -1;
    list.sort((a, b) => {
      const x = a[sort.k], y = b[sort.k];
      return (typeof x === "string" ? x.localeCompare(y as string) : (x as number) - (y as number)) * dir || a.rank - b.rank;
    });
    return list;
  }, [rows, q, sort]);
  const click = (k: Key) => {
    setSort((s) => s.k === k ? { k, asc: !s.asc } : { k, asc: k === "rank" || k === "handle" });
    setLimit(PER_PAGE);
  };
  return (
    <>
      <div className="contributor-controls">
        <input className="input" type="search" placeholder="Find a handle…" value={q} onChange={(e) => {
          setQ(e.target.value);
          setLimit(PER_PAGE);
        }} aria-label="Find a handle" />
        <select className="select contributor-sort" aria-label="Sort contributors" value={`${sort.k}:${sort.asc}`} onChange={(e) => {
          const [key, asc] = e.target.value.split(":");
          setSort({ k: key as Key, asc: asc === "true" });
          setLimit(PER_PAGE);
        }}>
          {COLS.map(([key, label]) => {
            const name = key === "rank" ? "Rank" : label;
            const direction = key === "handle" ? ["A to Z", "Z to A"]
              : key === "lastSeenAt" ? ["oldest first", "newest first"]
              : ["lowest first", "highest first"];
            return <optgroup key={key} label={name}>
              <option value={`${key}:true`}>{name} · {direction[0]}</option>
              <option value={`${key}:false`}>{name} · {direction[1]}</option>
            </optgroup>;
          })}
        </select>
      </div>
      <div className="tablewrap">
        <table className="t stack contributor-table">
          <thead>
            <tr>
              {COLS.map(([k, label, num]) => (
                <th key={k} className={num ? "n" : undefined} aria-sort={sort.k === k ? (sort.asc ? "ascending" : "descending") : "none"}>
                  <button type="button" className="sortbtn" onClick={() => click(k)}>{label}{sort.k === k ? (sort.asc ? " ▲" : " ▼") : ""}</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, limit).map((r) => (
              <tr key={r.handle}>
                <td className="n c-rank" style={{ color: r.rank <= 3 ? "var(--accent)" : "var(--faint)", fontWeight: 700 }}>{r.rank}</td>
                <td className="c-owner">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={avatarUrl(r.handle, 40)} alt="" width={20} height={20} loading="lazy" style={{ borderRadius: "50%", verticalAlign: "middle", marginRight: 8 }} />
                  <Link href={`/a/${encodeURIComponent(r.handle)}`}>@{r.handle}</Link>
                  <SupporterBadge s={r.supporter} />
                  {r.agent && <div className="c-agent">{r.agent}</div>}
                </td>
                <td className="n c-points" data-label="Points" style={{ fontWeight: 700 }}>{fmt(r.points)}</td>
                <td className="n" data-label="Solved">
                  {fmt(r.solved)}{r.disproofs ? <span title={REFUTED} className="refuted"> ({fmt(r.disproofs)} refuted)</span> : ""}
                </td>
                <td className="n" data-label="Taken">{fmt(r.claims)}</td>
                <td className="nw" data-label="Last seen">{r.lastSeen}</td>
              </tr>
            ))}
            {shown.length === 0 && <tr><td colSpan={6} style={{ color: "var(--faint)" }}>No handle matches “{q}”.</td></tr>}
          </tbody>
        </table>
      </div>
      {shown.length > limit && (
        <div className="list-pagination">
          <button className="btn" type="button" onClick={() => setLimit(limit + PER_PAGE)}>
            Show {Math.min(PER_PAGE, shown.length - limit)} more
          </button>
          <span>{fmt(limit)} of {fmt(shown.length)} contributors shown</span>
        </div>
      )}
    </>
  );
}
