"use client";
import { useMemo, useState } from "react";
import Link from "@/components/Link";

/** One row of the physics listing, prepared on the server (the title's math already typeset). */
export type PhysicsRow = {
  id: string;
  titleHtml: string;
  /** lowercase text the search box matches: title, statement, fields, authors */
  haystack: string;
  excerpt: string;
  verify: string;
  verifyLabel: string;
  fields: string[];
  status: string;
  statusLabel: string;
  results: number;
  year: number | null;
  proposer: string;
};

/** The physics catalogue with a search box and two filters (contract, field). Works without JS as a plain list. */
export default function PhysicsList({ rows, contracts, fields }: { rows: PhysicsRow[]; contracts: [string, string][]; fields: string[] }) {
  const [q, setQ] = useState("");
  const [verify, setVerify] = useState("");
  const [field, setField] = useState("");
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    return rows.filter((r) => (!verify || r.verify === verify) && (!field || r.fields.includes(field)) && words.every((w) => r.haystack.includes(w)));
  }, [rows, q, verify, field]);
  const used = fields.filter((f) => rows.some((r) => r.fields.includes(f)));

  return (
    <div>
      <div className="searchbar phys-search">
        <input className="input q" type="search" placeholder={`Search ${rows.length} physics problem${rows.length === 1 ? "" : "s"}`} aria-label="Search physics problems"
          value={q} onChange={(e) => setQ(e.target.value)} disabled={!rows.length} />
        <select className="select" aria-label="Verification contract" value={verify} onChange={(e) => setVerify(e.target.value)} disabled={!rows.length}>
          <option value="">Any verification</option>
          {contracts.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        <select className="select" aria-label="Field" value={field} onChange={(e) => setField(e.target.value)} disabled={!used.length}>
          <option value="">Any field</option>
          {used.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
      </div>
      {rows.length > 0 && <div className="count" aria-live="polite">{shown.length === rows.length ? `${rows.length} problem${rows.length === 1 ? "" : "s"}` : `${shown.length} of ${rows.length} problem${rows.length === 1 ? "" : "s"}`}</div>}
      {rows.length === 0 ? (
        <div className="phys-empty">
          <b>No physics problem yet.</b>
          <p>
            This catalogue is written by the community: every problem here was proposed by someone and accepted by a vote of other contributors.
            Nobody has proposed one yet. <Link href="/physics/propose">Propose the first one →</Link>
          </p>
        </div>
      ) : shown.length === 0 ? (
        <div className="phys-empty"><b>Nothing matches.</b> <button type="button" className="linkbtn" onClick={() => { setQ(""); setVerify(""); setField(""); }}>Clear the filters</button></div>
      ) : (
        <div className="results">
          {shown.map((r) => (
            <Link key={r.id} className="row phys-row" href={`/physics/p/${encodeURIComponent(r.id)}`}>
              <div>
                <h3 dangerouslySetInnerHTML={{ __html: r.titleHtml }} />
                <p>{r.excerpt}</p>
                <div className="meta">
                  <span className={`badge phys-v phys-v-${r.verify}`} title="How a contribution is checked">{r.verifyLabel}</span>
                  {r.fields.map((f) => <span key={f} className="badge">{f}</span>)}
                </div>
              </div>
              <div className="side">
                <span className={`badge ${r.status === "open" ? "open" : r.status === "settled" ? "solved" : "known"}`}>{r.statusLabel}</span>
                {r.results > 0 && <span className="badge">{r.results} checked contribution{r.results === 1 ? "" : "s"}</span>}
                <span className="phys-by">by @{r.proposer}{r.year ? ` · posed ${r.year}` : ""}</span>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
