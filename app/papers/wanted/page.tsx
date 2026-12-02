import Link from "@/components/Link";
import MathTitle from "@/components/MathTitle";
import { writeupsWanted } from "@/lib/writeups";

export const metadata = { title: "Write-ups wanted", description: "Every machine-checked, review-confirmed result still waiting for a human exposition." };

export default function Wanted() {
  const all = writeupsWanted();
  return (
    <main className="wrap prose" style={{ maxWidth: 1000 }}>
      <div className="crumbs"><Link href="/papers">Papers</Link></div>
      <h1>Write-ups wanted</h1>
      <p>
        {all.filter((w) => !w.paper).length} results proved in Lean and confirmed by statement review, still without a paper, most notable first.
        Pick one and <b>volunteer</b>: the issue becomes the place to coordinate with the solver, other mathematicians and drafting agents.{" "}
        <Link href="/papers/how">How write-ups are made</Link>.
      </p>
      <table className="t action-table" role="table">
        <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Result</th><th scope="col" role="columnheader">Source</th><th scope="col" role="columnheader">Review note</th><th scope="col" role="columnheader">Links</th></tr></thead>
        <tbody role="rowgroup">
          {all.map((w) => (
            <tr role="row" key={w.problem.id}>
              <td role="cell" className="action-title"><Link href={`/p/${encodeURIComponent(w.problem.id)}`}><MathTitle text={w.problem.title} /></Link></td>
              <td role="cell">{w.problem.source}</td>
              <td role="cell" style={{ color: "var(--muted)", fontSize: ".85rem" }}>{w.note}</td>
              <td role="cell" className="action-links">
                <a href={w.proofUrl} target="_blank" rel="noreferrer">proof</a>
                {w.paper ? <Link href={`/papers/${w.paper}`}>paper</Link> : <a href={w.volunteerUrl} target="_blank" rel="noreferrer">volunteer</a>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
