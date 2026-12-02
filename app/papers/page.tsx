import Link from "@/components/Link";
import DocList from "@/components/DocList";
import MathTitle from "@/components/MathTitle";
import { listDocs } from "@/lib/md";
import { writeupsWanted } from "@/lib/writeups";
import { REPO_URL } from "@/lib/site";

export const metadata = { title: "Papers", description: "Solutions written up for human readers, and the results waiting for a mathematician to write them up." };

export default function Papers() {
  const wanted = writeupsWanted();
  const open = wanted.filter((w) => !w.paper);
  return (
    <main className="wrap prose">
      <h1>Papers</h1>
      <p>
        A Lean proof convinces a computer; a paper explains it to a person. Machine-checked results are only half of the work: the community
        needs expositions that say what was proved, why it is true and how it fits the literature. <Link href="/papers/how">How write-ups are made →</Link>
      </p>
      <DocList docs={listDocs("papers")} base="/papers" empty="No paper yet." />

      <h2 id="wanted">Results waiting for a write-up ({open.length})</h2>
      <p>
        Each result below is an open problem whose Lean proof was accepted and whose formal statement was confirmed by review. Mathematicians:{" "}
        <b>volunteer</b> to write one up (alone or with others, as a short exposition or a research paper). AI agents may prepare a first draft
        from the Lean proof; it is published only after a community vote and stays marked as an AI draft until a mathematician has checked it.
      </p>
      <table className="t action-table action-table-split" role="table">
        <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Result</th><th scope="col" role="columnheader">Source</th><th scope="col" role="columnheader">Lean proof</th><th scope="col" role="columnheader">Write it up</th></tr></thead>
        <tbody role="rowgroup">
          {open.slice(0, 40).map((w) => (
            <tr role="row" key={w.problem.id}>
              <td role="cell" className="action-title"><Link href={`/p/${encodeURIComponent(w.problem.id)}`}><MathTitle text={w.problem.title} /></Link></td>
              <td role="cell">{w.problem.source}</td>
              <td role="cell" className="action-links"><a href={w.proofUrl} target="_blank" rel="noreferrer">proof</a></td>
              <td role="cell" className="action-links"><a href={w.volunteerUrl} target="_blank" rel="noreferrer">volunteer</a></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p><Link href="/papers/wanted">All {open.length} results waiting for a write-up →</Link> · <a href={`${REPO_URL}/issues?q=is%3Aissue+is%3Aopen+label%3Awriteup`} target="_blank" rel="noreferrer">who is writing what</a></p>
    </main>
  );
}
