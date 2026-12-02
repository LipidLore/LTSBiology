import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "@/components/Link";
import { physicsProblem, physicsProblems } from "@/lib/physics";
import { STATUS_LABEL, VERIFY, type PhysicsProblem } from "@/lib/physics-core";
import { physicsReportUrl, physicsReportsUrl, physicsSourceUrl } from "@/lib/physics-links";
import { renderStatement, renderTitle, plain } from "@/lib/render";
import { decodeParam, REPO_URL } from "@/lib/site";

type Props = { params: Promise<{ id: string }> };

export function generateStaticParams() {
  return physicsProblems().map((p) => ({ id: p.id }));
}

async function load(params: Props["params"]): Promise<PhysicsProblem | null> {
  return physicsProblem(decodeParam((await params).id));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const p = await load(params);
  return p ? { title: `${p.title} (physics)`, description: plain(p.statement, 180), alternates: { canonical: `/physics/p/${encodeURIComponent(p.id)}` } } : {};
}

/** What to submit for this problem, by contract. Paths are relative to the repository root. */
function deliverableFiles(p: PhysicsProblem): { path: string; what: string }[] {
  const dir = `evidence/physics/${p.id}/<your-login>-<n>`;
  switch (p.verify) {
    case "lean":
      return [
        { path: `physics/statements/${p.id}.lean`, what: "first, if it does not exist yet: the formal statement, reviewed by people before any proof counts" },
        { path: `physics/proofs/${p.id}.lean`, what: "the proof (or disproof) of that statement" },
      ];
    case "certified":
      return [
        { path: `${dir}/run.py`, what: "a program that prints, on its last line, {\"interval\": [\"lo\", \"hi\"]} with exact endpoints" },
        { path: `${dir}/claim.json`, what: "{\"interval\": [\"p/q\", \"p/q\"]}: the enclosure you claim" },
        { path: `${dir}/README.md`, what: "the method and its error analysis, for the person who reads the program" },
      ];
    case "reproducible":
      return [
        { path: `${dir}/run.py`, what: "a program that prints its result as JSON on its last line" },
        { path: `${dir}/claim.json`, what: "{\"result\": …, \"tolerance\": \"1e-9\"}" },
        { path: `${dir}/README.md`, what: "what is computed, the parameters, the expected run time" },
      ];
    case "review":
      return [{ path: `${dir}/review.md`, what: "the argument, written for careful reading, with every step and reference" }];
  }
}

export default async function PhysicsProblemPage({ params }: Props) {
  const p = await load(params);
  if (!p) notFound();
  const v = VERIFY[p.verify];
  const refs = p.references;
  const statusClass = p.status === "open" ? "open" : p.status === "settled" ? "solved" : "known";

  return (
    <main className="wrap">
      <div className="crumbs"><Link href="/physics">Physics</Link> / {p.fields.join(" · ")}</div>
      <h1 className="ptitle" dangerouslySetInnerHTML={{ __html: renderTitle(p.title) }} />
      <div className="phys-badges">
        <span className={`badge ${statusClass}`}>{STATUS_LABEL[p.status]}</span>
        <Link href={`/physics/verify#${p.verify}`} className={`badge phys-v phys-v-${p.verify}`} title="How a contribution is checked">{v.label}</Link>
        {p.fields.map((f) => <span key={f} className="badge">{f}</span>)}
      </div>

      <div className="pgrid">
        <div>
          {p.reviews.length > 0 && (
            <section className="panel phys-flag" id="reviews">
              <h4>Community review findings</h4>
              <ul className="feed phys-feed">
                {p.reviews.map((r) => (
                  <li key={r.issue}>
                    <time>{r.date}</time>
                    <span>
                      <b>{r.finding === "settled" ? "Settled elsewhere" : r.finding === "misstated" ? "Not precise or mis-stated" : "Not checkable as promised"}</b>: {r.note}{" "}
                      (<a href={`${REPO_URL}/issues/${r.issue}`} target="_blank" rel="noreferrer">#{r.issue}</a>)
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section className="panel">
            <h4>The problem</h4>
            <div className="statement" dangerouslySetInnerHTML={{ __html: renderStatement(p.statement) }} />
          </section>

          {p.quantity && (
            <section className="panel">
              <h4>Quantity to compute</h4>
              <div className="statement phys-small" dangerouslySetInnerHTML={{ __html: renderStatement(p.quantity) }} />
            </section>
          )}

          <section className="panel">
            <h4>Why it is open (from the proposer)</h4>
            <div className="phys-text" dangerouslySetInnerHTML={{ __html: renderStatement(p.why_open) }} />
            <ol className="phys-refs">
              {refs.map((u) => <li key={u}><a href={u} target="_blank" rel="noreferrer">{u.replace(/^https:\/\//, "")}</a></li>)}
            </ol>
          </section>

          <section className="panel" id="contract">
            <h4>Verification contract: {v.label}</h4>
            <p className="phys-note">{p.verify_note}</p>
            <dl className="kv phys-kv">
              <dt>Submit</dt><dd>{v.deliverable}</dd>
              <dt>Checked by</dt><dd>{v.check}</dd>
              <dt>Accepted means</dt><dd>{v.accepted}</dd>
              <dt>At most</dt><dd>{v.ceiling}</dd>
            </dl>
            <p className="phys-fine"><Link href="/physics/verify">How verification works for physics →</Link></p>
          </section>

          <section className="panel" id="results">
            <h4>Checked contributions ({p.results.length})</h4>
            {p.results.length === 0 ? (
              <p className="phys-fine">None yet.</p>
            ) : (
              <ul className="feed phys-feed">
                {p.results.map((r) => (
                  <li key={`${r.pr}-${r.date}`}>
                    <time>{r.date}</time>
                    <span>
                      <span className="badge">{r.outcome}{r.signed_off ? " · signed off" : ""}</span>{" "}
                      {r.summary} by {r.by.map((b) => `@${b}`).join(", ")} (<a href={`${REPO_URL}/pull/${r.pr}`} target="_blank" rel="noreferrer">#{r.pr}</a>)
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

        </div>

        <aside>
          <section className="panel">
            <h4>Contribute</h4>
            <p className="phys-fine">Open a pull request titled <code>Physics result: {p.id}</code> that adds:</p>
            <ul className="phys-files">
              {deliverableFiles(p).map((f) => <li key={f.path}><code>{f.path}</code><span>{f.what}</span></li>)}
            </ul>
            <p className="phys-fine">
              The check named by the contract decides what is recorded. Work on one problem at a time and say in the pull request what you used
              (model, code, references).
            </p>
          </section>
          <section className="panel">
            <h4>About this problem</h4>
            <dl className="kv">
              <dt>Proposed by</dt><dd><a href={`https://github.com/${p.proposer}`} target="_blank" rel="noreferrer">@{p.proposer}</a>, accepted by a community vote</dd>
              {p.authors?.length ? <><dt>Posed by</dt><dd>{p.authors.join(", ")}</dd></> : null}
              {p.year ? <><dt>Year</dt><dd>{p.year}</dd></> : null}
              <dt>Source</dt><dd><a href={physicsSourceUrl(p.id)} target="_blank" rel="noreferrer">{p.id}.json</a></dd>
              <dt>Licence</dt><dd>Text by its proposer, CC BY-SA 4.0</dd>
            </dl>
          </section>
          <section className="panel">
            <h4>Something wrong?</h4>
            <p className="phys-fine">
              Already settled, not precise, or a contract that promises more than its check? <a href={physicsReportUrl(p.id)} target="_blank" rel="noreferrer">Open a review report</a>{" "}
              (<a href={physicsReportsUrl(p.id)} target="_blank" rel="noreferrer">open reports</a>). A correction to the text is a pull request that changes{" "}
              <code>content/physics/problems/{p.id}.json</code>, merged by a maintainer.
            </p>
          </section>
        </aside>
      </div>
    </main>
  );
}
