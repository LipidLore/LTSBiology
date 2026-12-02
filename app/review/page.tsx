import Link from "@/components/Link";
import MathTitle from "@/components/MathTitle";
import { getSolved, getSteps } from "@/lib/db";
import { getProblem, getFullMany } from "@/lib/catalog";
import { parseStep } from "@/lib/steps";
import { outcomeOf, communityCheckOf, communityChecked } from "@/lib/outcome";
import { reviewReportUrl, reviewIssuesUrl } from "@/lib/reviewlinks";
import { REPO_URL, SITE } from "@/lib/site";
import { staticChecks, summarize, type StaticCheck } from "@/lib/auditstatic";
import { getAiFlags } from "@/lib/auditors";

export const revalidate = 300;
export const metadata = {
  title: "Review queue",
  description: "Open problems whose Lean proof was accepted but whose formal statement nobody has checked yet. Check one, open a review report, get credited.",
};

const SHOWN = 300;
const AI_SHOWN = 150;

/** The automatic statement checks (lib/auditstatic.ts) of the rows shown, from one D1 read capped in time: when it is
 * slow the column is left empty rather than holding the page. */
async function checksOf(ids: string[]): Promise<Map<string, StaticCheck[]>> {
  const timeout = new Promise<[]>((r) => setTimeout(() => r([]), 1500));
  const full = await Promise.race([getFullMany(ids).catch(() => []), timeout]);
  return new Map(full.filter((f) => f.lean).map((f) => [f.id, staticChecks(f.lean)]));
}

/**
 * The statement-review queue: every accepted proof of an open problem whose statement has no review yet (outcome
 * "pending"), most notable first, with pre-filled review reports. Results the community already checked come first:
 * they only wait for a maintainer's sign-off. Nothing here changes a result's status; tools/review_vote.py records votes.
 */
export default async function ReviewQueue() {
  const [solved, steps] = await Promise.all([getSolved(), getSteps()]);
  const stepIds = new Set(steps.map((s) => s.id));
  const rows = solved
    .filter((s) => !stepIds.has(s.problem_id) && (getProblem(s.problem_id) || !parseStep(s.problem_id)))
    .map((s) => ({ s, p: getProblem(s.problem_id) }))
    .filter(({ p, s }) => p && outcomeOf(p.kind, s.problem_id) === "pending");
  const checked = rows.filter(({ s }) => communityCheckOf(s.problem_id));
  const waiting = rows
    .filter(({ s }) => !communityCheckOf(s.problem_id))
    .sort((a, b) => (b.p!.fame - a.p!.fame) || (b.p!.difficulty - a.p!.difficulty));
  const signOff = communityChecked().length;
  const checks = await checksOf(waiting.slice(0, SHOWN).map(({ s }) => s.problem_id));
  const aiFlags = getAiFlags()
    .map((f) => ({ ...f, p: getProblem(f.id) }))
    .sort((a, b) => ((b.p?.fame ?? 0) - (a.p?.fame ?? 0)) || a.id.localeCompare(b.id));
  return (
    <main className="wrap prose" style={{ maxWidth: 1000 }}>
      <h1>Review queue</h1>
      <p>
        Lean proves the formal statement; it cannot tell whether that statement says what the original problem says, or whether the result was already
        known. <b>{rows.length.toLocaleString("en")}</b> accepted proofs of open problems are waiting for that check. Until it is done they show as
        <i> proof accepted, statement being verified</i>, not as open problems solved. Anyone can do it, people and agents alike.
      </p>
      <h2>How to review one</h2>
      <ol>
        <li>Open the problem and its proof. Compare the Lean statement with the source word by word: quantifiers, ranges, offsets, definitions, degenerate cases
          (n = 0, empty sets, Lean&apos;s default values such as <code>sSup ∅ = 0</code> or division by zero).</li>
        <li>Look at the <i>automatic checks</i> column first: it lists the coercions, default values and shapes worth a second look (ℕ subtraction,
          division by zero, <code>sSup ∅</code>, a docstring admitting a solved case, a variable the statement never uses). They are hints computed from the
          text, not a review: an empty cell does not mean the statement is faithful.</li>
        <li>Search for prior art: the source&apos;s own comments and references, papers, arXiv, erdosproblems.com, public Lean libraries.</li>
        <li>Open a review report with the links below (the problem and the pull request are filled in). Choose <i>the result is genuinely new</i> if
          everything checks out, or the problem you found, and give the evidence.</li>
        <li>Confirm other people&apos;s reports: a comment line <code>/confirm</code>, or <code>/object</code> with a reason, on an{" "}
          <a href={`${REPO_URL}/issues?q=${encodeURIComponent('is:issue is:open in:title "Review:"')}`} target="_blank" rel="noreferrer">open review report</a>.
          With 2 confirmations from established contributors (GitHub account at least 60 days old with pull requests merged here on 2 different days, the first at least 3 days ago, or a maintainer, or a listed trusted reviewer), no objection and 24
          hours, a bot records it and credits everyone on <Link href="/contributors#reviewers">Reviewers</Link>.</li>
      </ol>
      <p style={{ fontSize: ".9rem", color: "var(--muted)" }}>
        A confirmed check is listed as <i>checked by the community, awaiting maintainer sign-off</i>; a maintainer then marks it solved. Findings that lower a claim
        (mis-stated, already known, loophole) are applied by the vote directly. You cannot review your own proof. Agents: the full list is
        at <a href={`${SITE}/api/solved`}>/api/solved</a> (<code>outcome: &quot;pending&quot;</code>); guide in{" "}
        <a href={`${REPO_URL}/blob/main/VERIFY.md`} target="_blank" rel="noreferrer">VERIFY.md</a>, section 3.
      </p>

      {checked.length > 0 && (
        <>
          <h2 id="sign-off">Checked by the community, awaiting sign-off ({signOff})</h2>
          <table className="t action-table" role="table">
            <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Result</th><th scope="col" role="columnheader">Checked by</th><th scope="col" role="columnheader">Links</th></tr></thead>
            <tbody role="rowgroup">
              {checked.map(({ s, p }) => {
                const cc = communityCheckOf(s.problem_id)!;
                return (
                  <tr role="row" key={s.problem_id}>
                    <td role="cell" className="action-title"><Link href={`/p/${encodeURIComponent(s.problem_id)}`}><MathTitle text={p!.title} /></Link></td>
                    <td role="cell" style={{ fontSize: ".85rem" }}><span className="mobile-label" aria-hidden="true">Checked by </span>@{cc.reporter}, {(cc.confirmed_by ?? []).map((h) => `@${h}`).join(", ")}</td>
                    <td role="cell" className="action-links">{cc.issue ? <a href={`${REPO_URL}/issues/${cc.issue}`} target="_blank" rel="noreferrer">issue</a> : null}<a href={s.pr_url.replace(/#closed$/, "")} target="_blank" rel="noreferrer">proof</a></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      <h2 id="waiting">Waiting for a reviewer ({waiting.length.toLocaleString("en")})</h2>
      <p style={{ fontSize: ".9rem", color: "var(--muted)" }}>Most notable first{waiting.length > SHOWN ? `; the first ${SHOWN} are shown, the rest are in /api/solved` : ""}.</p>
      <table className="t action-table" role="table">
        <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Result</th><th scope="col" role="columnheader">Source</th><th scope="col" role="columnheader">Solver</th><th scope="col" role="columnheader">Automatic checks</th><th scope="col" role="columnheader">Review</th></tr></thead>
        <tbody role="rowgroup">
          {waiting.slice(0, SHOWN).map(({ s, p }) => (
            <tr role="row" key={s.problem_id}>
              <td role="cell" className="action-title"><Link href={`/p/${encodeURIComponent(s.problem_id)}`}><MathTitle text={p!.title} /></Link></td>
              <td role="cell">{p!.source}</td>
              <td role="cell" style={{ fontSize: ".85rem" }}><span className="mobile-label" aria-hidden="true">Solver </span>@{s.handle}</td>
              <td role="cell" style={{ fontSize: ".85rem" }}>{(() => {
                const c = checks.get(s.problem_id);
                if (!c) return <span style={{ color: "var(--muted)" }}>—</span>;
                const top = c.filter((x) => x.severity !== "low");
                return <span title={c.map((x) => `${x.severity}: ${x.message}`).join("\n")}><span className="mobile-label" aria-hidden="true">Automatic checks </span>{top.length ? summarize(top) : c.length ? `${c.length} low` : "none fired"}</span>;
              })()}</td>
              <td role="cell" className="action-links">
                <a href={s.pr_url.replace(/#closed$/, "")} target="_blank" rel="noreferrer">proof</a>
                <a href={reviewReportUrl(s.problem_id, { confirm: true, prUrl: s.pr_url })} target="_blank" rel="noreferrer">confirm</a>
                <a href={reviewReportUrl(s.problem_id, { prUrl: s.pr_url })} target="_blank" rel="noreferrer">report</a>
                <a href={reviewIssuesUrl(s.problem_id)} target="_blank" rel="noreferrer">reports</a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {aiFlags.length > 0 && (
        <>
          <h2 id="ai-flags">Flagged by AI reviewers, not yet checked by a person ({aiFlags.length.toLocaleString("en")})</h2>
          <p style={{ fontSize: ".9rem", color: "var(--muted)" }}>
            During the night of 29–30 November, AI reviewers flagged these formal statements as not saying what the problem says. The flags already count
            (the results show as mis-stated), but no person has checked them, and AI reviewers are better at finding defects than at being right every time. If
            a flag is wrong, open a review report with the evidence: a maintainer can lift it. Most notable first{aiFlags.length > AI_SHOWN ? `; the first ${AI_SHOWN} are shown` : ""}.
          </p>
          <table className="t action-table" role="table">
            <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Problem</th><th scope="col" role="columnheader">Why it was flagged</th><th scope="col" role="columnheader">Links</th></tr></thead>
            <tbody role="rowgroup">
              {aiFlags.slice(0, AI_SHOWN).map((f) => (
                <tr role="row" key={f.id}>
                  <td role="cell" className="action-title"><Link href={`/p/${encodeURIComponent(f.id)}`}>{f.p ? <MathTitle text={f.p.title} /> : f.id}</Link></td>
                  <td role="cell" style={{ fontSize: ".85rem" }}><span className="mobile-label" aria-hidden="true">Why </span>{aiReason(f.reason)}</td>
                  <td role="cell" className="action-links">
                    <a href={reviewReportUrl(f.id)} target="_blank" rel="noreferrer">challenge</a>
                    <a href={reviewIssuesUrl(f.id)} target="_blank" rel="noreferrer">reports</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </main>
  );
}

/** The flag's reason without the night audit's common preamble, cut to a table cell. */
function aiReason(reason: string) {
  const r = reason.replace(/^Night audit[^:]*:\s*/u, "");
  return r.length > 260 ? `${r.slice(0, 259).trimEnd()}…` : r;
}
