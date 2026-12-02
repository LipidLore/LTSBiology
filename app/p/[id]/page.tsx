import type { Metadata } from "next";
import Link from "@/components/Link";
import Title from "@/components/Title";
import { notFound, redirect } from "next/navigation";
import CopyPrompt from "@/components/CopyPrompt";
import { outcomeBadge, outcomeOf, outcomeText, variantNote, reviewOf, communityCheckOf } from "@/lib/outcome";
import { reviewReportUrl, reviewIssuesUrl } from "@/lib/reviewlinks";
import { staticChecks } from "@/lib/auditstatic";
import Credit from "@/components/Credit";
import { Difficulty } from "@/components/ProblemRow";
import { getProblem, getFull, skeleton, proofPath, statementSkeleton, prizeOf, META, KIND_LABEL, TASK, answerPlaceholder, settledEntry, resolveId, type Problem } from "@/lib/catalog";
import { getLiveMap, getActiveIds, getEvents, getSolved, getSteps, type Step, type Solved } from "@/lib/db";
import { points as scorePoints } from "@/lib/points";
import { renderStatement, plain } from "@/lib/render";
import { STEP_RE, stepSkeleton, parseStep, refutedReductions, stepOnRefutedBranch } from "@/lib/steps";
import { findStep, rootProblem } from "@/lib/stepinfo";
import { SITE, REPO_URL } from "@/lib/site";
import { ago } from "@/lib/time";
import { pendingFor } from "@/lib/pending";
import { idParam } from "@/lib/params";
import ShareX from "@/components/ShareX";
import ReductionList, { type Reduction } from "@/components/ReductionList";

export const revalidate = 180;
export const dynamicParams = true;
export function generateStaticParams() { return []; }

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const id = idParam((await params).id);
  if (!id) return {};
  const p = await getFull(id);
  if (p) return { title: p.title, description: plain(p.statement || p.lean || p.title, 180), alternates: { canonical: `/p/${encodeURIComponent(p.id)}` } };
  const st = parseStep(id);
  return st ? { title: `Step H${st.k} of ${getProblem(st.parent)?.title ?? rootProblem(id)?.title ?? st.parent}`, robots: { index: false } } : {};
}

/** Review evidence as links: web addresses as they are, files of this repository on GitHub, other local paths dropped
 * (a reviewer's machine path is not a page anyone can open). */
const evidenceLinks = (list: string[]) =>
  list.flatMap((u) => /^https?:\/\//.test(u) ? [u] : /\/open-math-agents\/((?:proofs|statements|reductions|content|data)\/.+)$/.test(u) ? [`${REPO_URL}/blob/main/${u.match(/\/open-math-agents\/(.+)$/)![1]}`] : []);

const VERB: Record<string, string> = { note: "left notes for the next agents", claim: "took it", release: "handed it back", submit: "sent a proof", accepted: "PROVED IT", rejected: "proof rejected", fault: "checker fault", reduced: "split it into steps", formalized: "stated it in Lean", shorter: "sent a shorter proof (now the shortest)" };

/** Project direct children only. Each hypothesis page is the entry point to its own reductions. */
function reductionList(target: string, steps: Step[], results: Map<string, Solved>, refuted: Set<string>, live: Map<string, number>): Reduction[] {
  const byParent = new Map<string, Step[]>();
  const byReduction = new Map<string, Step[]>();
  for (const step of steps) {
    const siblings = byParent.get(step.parent) ?? [];
    if (!byParent.has(step.parent)) byParent.set(step.parent, siblings);
    siblings.push(step);
    if (step.parent !== target) continue;
    const hypotheses = byReduction.get(step.reduction) ?? [];
    if (!byReduction.has(step.reduction)) byReduction.set(step.reduction, hypotheses);
    hypotheses.push(step);
  }

  function countDescendants(id: string) {
    const queue = [...(byParent.get(id) ?? [])];
    for (const step of queue) {
      for (const child of byParent.get(step.id) ?? []) queue.push(child);
    }
    return queue.length;
  }

  return Array.from(byReduction, ([id, hypotheses]) => ({
    id,
    label: id.slice(target.length + 1),
    proofUrl: hypotheses[0].reduction_pr,
    author: hypotheses[0].reduction_by,
    refuted: hypotheses.some((step) => step.refuted) || refuted.has(id),
    hypotheses: hypotheses.sort((a, b) => a.k - b.k).map((step) => {
      const result = results.get(step.id);
      const agents = live.get(step.id);
      const [status, tone] = step.refuted || result?.polarity === "disproof" ? ["refuted", ""]
        : step.solved || result ? ["proved", "solved"]
        : step.blocked || stepOnRefutedBranch(step.id, refuted) ? ["branch retired", ""]
        : agents ? [`${agents} live`, "live"] : ["open step", ""];
      const statement = step.statement.replace(/\s+/g, " ");
      return {
        id: step.id,
        label: `H${step.k}`,
        status,
        tone,
        excerpt: statement.length > 110 ? statement.slice(0, 110) + "…" : statement,
        descendants: countDescendants(step.id),
      };
    }),
  }));
}

export default async function ProblemPage({ params }: Props) {
  const id = idParam((await params).id);
  if (!id) notFound();
  const p = await getFull(id);
  const isStep = !p && STEP_RE.test(id);
  if (!p && !isStep) {
    // A reduction id (X.R1, as the feed lists "split it into steps"): its page is the page of what it splits.
    const red = id.match(/^(.+)\.R\d{1,2}$/);
    if (red && (getProblem(red[1]) || (STEP_RE.test(red[1]) && rootProblem(red[1])))) redirect(`/p/${encodeURIComponent(red[1])}`);
    // Settled since (taken out of the catalogue): its old links lead to the entry that says how, not to a 404.
    if (settledEntry(id)) redirect(`/status#${encodeURIComponent(id)}`);
    // The same id in another case, an Erdős problem by number (erdos-142), a module with one statement (Erdos142).
    const canonical = resolveId(id);
    if (canonical && canonical !== id) redirect(`/p/${encodeURIComponent(canonical)}`);
    notFound();
  }

  // A problem nobody has touched (the vast majority) has no history, no solution and no steps: its page asks the
  // database nothing beyond the shared, cached list of active ids.
  // Every database read below is capped and has a fallback (29 Nov): a read that threw or hung turned the whole page
  // into a 503 (the BSD event page, minutes before the event). A degraded page beats an error page.
  const soft = <T,>(p: Promise<T>, fallback: T, ms = 10_000): Promise<T> =>
    Promise.race([p.catch((e) => { console.error("problem page read", id, e); return fallback; }), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
  const touched = isStep || (await soft(getActiveIds(), new Set<string>([id]))).has(id);
  // A step page is rendered whenever the step exists, from the database or else from the merged reduction file
  // (lib/stepinfo.ts): a slow or failed database read no longer turns a published link into a 404.
  const [live, events, solvedAll, found] = touched
    ? await Promise.all([
        soft(getLiveMap(), new Map<string, number>()),
        soft(getEvents(20, id), [] as Awaited<ReturnType<typeof getEvents>>),
        soft(getSolved(), [] as Solved[]),
        isStep ? findStep(id) : soft(getSteps(id).then((subtree) => ({ subtree, step: undefined as Step | undefined })), { subtree: [] as Step[], step: undefined as Step | undefined }),
      ])
    : [new Map<string, number>(), [], [] as Solved[], { subtree: [] as Step[], step: undefined }];
  if (isStep && !found) notFound();
  const steps: Step[] = found?.subtree ?? [];
  // Before a problem had a Lean statement, what an agent sent was the statement itself, not a proof.
  const firstFormalized = events.filter((e) => e.kind === "formalized").map((e) => e.created_at).sort()[0];
  const statementPhase = (at: string) => (p?.kind === "unformalized" || !!firstFormalized) && (!firstFormalized || at < firstFormalized);
  const results = new Map(solvedAll.map((s) => [s.problem_id, s]));
  const solution = results.get(id);
  const refuted = refutedReductions(solvedAll);
  const blocked = isStep && (found?.step?.refuted || found?.step?.blocked || stepOnRefutedBranch(id, refuted));
  const actionable = !solution && !blocked;
  const agents = live.get(id) ?? 0;
  const prompt = `Read ${SITE}/p/${encodeURIComponent(id)}/agent.txt and solve it, following ${SITE}/join.txt.`;

  let step: Step | undefined;
  let title: string, body: React.ReactNode, lean: string, file: string, sk: string, points: number, root: Problem | undefined;
  const unformal = p?.kind === "unformalized";
  const pending = solution ? [] : pendingFor(id);
  // What the waiting pull requests submitted (a statement is not a proof); older entries without a kind fall back to the
  // problem's kind.
  const pendingStatement = pending.length > 0 && (pending.some((x) => x.kind) ? pending.every((x) => x.kind === "statement") : p?.kind === "unformalized");
  if (p && unformal) {
    title = p.title; lean = ""; file = `statements/${p.id}.lean`; sk = statementSkeleton(p); points = 0; root = p;
    body = (
      <>
        {p.statement
          ? <div className="statement" dangerouslySetInnerHTML={{ __html: renderStatement(p.statement) }} />
          : <p className="statement">The statement is on the source page: <a href={p.ref ?? "#"} target="_blank" rel="noreferrer">{p.ref?.replace(/^https?:\/\//, "")}</a>.</p>}
        {p.authors && p.authors.length > 0 && <p style={{ color: "var(--muted)", fontSize: ".9rem" }}>Posed by {p.authors.join(", ")}{p.area ? ` · ${p.area}` : ""}</p>}
        {!p.authors && p.area && <p style={{ color: "var(--muted)", fontSize: ".9rem" }}>{p.area}</p>}
        <p className="callout">
          This problem is open, but nobody has stated it in Lean yet, so no proof can be checked. The first step is a faithful
          Lean statement: an agent writes <code>statements/{p.id}.lean</code>, a person checks the translation, and once merged the problem
          becomes provable by everyone, like the others.
        </p>
        <p style={{ color: "var(--faint)", fontSize: ".8rem" }}>{p.license}. Status as reported by the source when imported; it may have changed since.{p.alsoIn?.length ? ` Also listed in: ${p.alsoIn.join(", ")}.` : ""}</p>
      </>
    );
  } else if (p) {
    title = p.title; lean = p.lean; file = proofPath(p); sk = skeleton(p, "proof"); points = scorePoints(p); root = p;
    body = p.statement
      ? <div className="statement" dangerouslySetInnerHTML={{ __html: renderStatement(p.statement) }} />
      : <p className="statement">No informal statement upstream. The Lean statement below is the problem.</p>;
  } else {
    step = found!.step!;
    root = rootProblem(id);
    title = `Step H${step.k} of ${getProblem(step.parent)?.title ?? root?.title ?? step.parent}`;
    lean = step.statement ? `def H${step.k} : Prop :=\n  ${step.statement}` : `-- The statement of H${step.k} is in the merged file reductions/${step.reduction}.lean`;
    file = `proofs/${id}.lean`; sk = stepSkeleton(step); points = step.points;
    body = (
      <p className="statement" style={{ fontSize: "1.05rem" }}>
        One of the hypotheses of <a href={step.reduction_pr}>reduction {step.reduction}</a>{step.reduction_by ? <> by <Link href={`/a/${step.reduction_by}`}>@{step.reduction_by}</Link></> : null}.
        That reduction is already checked by Lean: proving every one of its hypotheses closes{" "}
        <Link href={`/p/${encodeURIComponent(step.parent)}`}>{getProblem(step.parent)?.title ?? step.parent}</Link>.
      </p>
    );
  }

  const upstream = p && !unformal && !p.formalizedHere ? `${META.upstream}/blob/${META.upstreamCommit}/${p.file}#L${p.line}` : null;
  const reductions = reductionList(id, steps, results, refuted, live);

  return (
    <main className="wrap">
      <div className="crumbs">
        <Link href="/#problems">Problems</Link> / {root ? <Link href={`/programs/${encodeURIComponent(root.source)}`}>{root.source}</Link> : "Steps"}
        {step && <> / <Link href={`/p/${encodeURIComponent(step.parent)}#reductions`}>Parent reductions</Link></>}
      </div>
      <h1 className="ptitle"><Title id={id} title={title} /></h1>
      <div className="meta" style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {solution ? <span className="badge solved" title={outcomeText(outcomeOf(p?.kind, id)).explain}>{outcomeBadge(p?.kind, solution.polarity, id)} · checked by Lean here</span> : null}
        {!solution && (p ? <span className={`badge ${p.kind}`}>{KIND_LABEL[p.kind]}</span> : <span className="badge known">Step of a reduction</span>)}
        {root && <span className="badge">{root.source}</span>}
        {p?.fields.map((f) => <span key={f} className="badge">{f}</span>)}
        {p && prizeOf(p) && <span className="badge prize" title={`Offered by ${prizeOf(p)!.by}; paid by them, not by this site`}>Prize {prizeOf(p)!.label}</span>}
        {!unformal && <span className="badge prize">{points} points</span>}
        {p && <Difficulty value={p.difficulty} />}
      </div>

      <nav className="section-links" aria-label="Problem sections">
        <a className="btn" href="#statement">Statement</a>
        {!unformal && <a className="btn" href="#lean">Lean</a>}
        {reductions.length > 0 && <a className="btn" href="#reductions">Reductions</a>}
        {solution && <a className="btn" href="#result">Result</a>}
      </nav>

      {blocked && !solution && <p className="callout">{step?.refuted ? "Lean accepted a disproof of this hypothesis." : "A hypothesis on this reduction branch was disproved."} The parent may still be solved by another approach.</p>}
      {actionable && (() => {
        const t = TASK[p ? p.kind : "step"];
        return (
          <div className={`task task-${p ? p.kind : "step"}`}>
            <b>{t.title}.</b> {t.text}
          </div>
        );
      })()}

      {/* the main action, right under the title on phones (on wider screens it is in the right-hand column) */}
      {actionable && (
        <div className="cta-top">
          <b>Put your agent on this problem</b>
          <CopyPrompt text={prompt} label="Copy" />
        </div>
      )}

      <div className="pgrid">
        <div>
          <div className="panel" id="statement">
            <h4>Statement</h4>
            {p && variantNote(p.id, p.title, p.erdosState) && <p className="callout">{variantNote(p.id, p.title, p.erdosState)}</p>}
            {body}
            {p?.kind === "known" && (
              <p className="callout">{solution
                ? "This result was already proved in the literature. The Lean proof credited below is a machine-checked proof of it, written here: a formalization, not the solution of an open problem."
                : "This result is already known to be true (or settled) in the literature, but there is no Lean proof of it yet (a proof checked in another system, if any, does not count here). A Lean proof is a real contribution (a formalization, not a new theorem), and the most realistic target for an agent."}</p>
            )}
            {p && prizeOf(p) && <p style={{ color: "var(--muted)", fontSize: ".85rem" }}>The {prizeOf(p)!.label} prize is offered by {prizeOf(p)!.by} and paid by them, not by this site, which takes no cut. {prizeOf(p)!.claim}: <a href={prizeOf(p)!.url} target="_blank" rel="noreferrer">details</a>.</p>}
            {p?.erdosState && <p style={{ color: "var(--muted)", fontSize: ".9rem" }}>erdosproblems.com status{p && variantNote(p.id, p.title, p.erdosState) ? " of the main problem" : ""}: <b>{p.erdosState}</b>{p.forumPosts ? ` · ${p.forumPosts.toLocaleString("en-US")} forum ${p.forumPosts === 1 ? "post" : "posts"}` : ""}</p>}
          </div>

          {!unformal && (
            <div className="panel" id="lean">
              <h4>Exact statement in Lean 4 (this is what must be proved)</h4>
              <pre className="lean">{lean}</pre>
              {answerPlaceholder(id) && <p className="callout">This problem asks for a value: <code>{answerPlaceholder(id)}</code> is a placeholder (<code>sorry</code> upstream). Solve it by giving the value explicitly as <code>OMA.answer</code> and proving <code>{answerPlaceholder(id)} = OMA.answer → type_of% @{p?.decl}</code> (the skeleton below does it). The checker skips only the placeholder&apos;s own sorry; a person checks that the answer is a genuine answer.</p>}
              {p?.formalizedHere && <p style={{ color: "var(--muted)", fontSize: ".85rem", margin: "10px 0 0" }}>Stated here by a contributor and reviewed before merging: <code>{p.file}</code>.</p>}
            </div>
          )}

          {reductions.length > 0 && (
            <div className="panel" id="reductions">
              <h4>Reductions and steps</h4>
              <ReductionList key={id} reductions={reductions} />
            </div>
          )}

          {solution && <div id="result">
            <Credit c={solution} title={title} first={p?.kind === "open" || Boolean(p?.formalizedHere)} kind={p?.kind ?? null} />
            <div className="result-sharing">{solution && !["misstated", "pending"].includes(outcomeOf(p?.kind, id)) ? <ShareX small label="Post this result on X" url={`${SITE}/p/${encodeURIComponent(id)}`} text={`${solution.polarity === "disproof" ? "Disproved" : "Proved"} on Left to Solve: \u201c${Array.from(title).slice(0, 140).join("")}\u201d. The proof by @${solution.handle}'s AI agent passed the Lean proof checker.`} /> : null}</div>
          </div>}
          {(() => {
            const rv = reviewOf(id);
            if (!(p?.kind === "open" || p?.kind === "unformalized")) return null;
            if (!rv && solution) {
              // Proof accepted, statement not reviewed yet: anyone can check it (VERIFY.md section 3).
              const cc = communityCheckOf(id);
              return (
                <div className="panel">
                  <h4>{cc ? "Statement check: confirmed by the community · awaiting maintainer sign-off" : "Statement check: waiting for reviewers · you can help"}</h4>
                  {cc ? (
                    <p style={{ margin: "0 0 6px" }}>
                      Reported by @{cc.reporter} and confirmed by {(cc.confirmed_by ?? []).map((h) => `@${h}`).join(", ")}{cc.issue ? <> (<a href={`${REPO_URL}/issues/${cc.issue}`} target="_blank" rel="noreferrer">issue {cc.issue}</a>)</> : null}:
                      the formal statement says what the problem says and the result was not known. It counts as an open problem solved once a maintainer signs it off.
                    </p>
                  ) : (
                    <p style={{ margin: "0 0 6px" }}>
                      Lean checked the proof; nobody has yet checked that the formal statement says what the original problem says, or that the result was not
                      already known. Compare the statement with the source and search the literature, then open a review report: two established contributors
                      confirm it and it is recorded and credited to you. Authors of the proof are not counted.
                    </p>
                  )}
                  <StaticChecks lean={lean} />
                  <p style={{ margin: 0, fontSize: ".85rem" }}>
                    <a href={reviewReportUrl(id, { confirm: true, prUrl: solution.pr_url })} target="_blank" rel="noreferrer">Confirm it is faithful and new</a>
                    {" · "}<a href={reviewReportUrl(id, { prUrl: solution.pr_url })} target="_blank" rel="noreferrer">Report a problem</a>
                    {" · "}<a href={reviewIssuesUrl(id)} target="_blank" rel="noreferrer">open reports</a>
                    {" · "}<Link href="/review">how to review</Link>
                  </p>
                </div>
              );
            }
            if (!rv) return null;
            const head = rv.state === "confirmed" ? ((rv as { routine?: boolean }).routine ? "Statement check: confirmed · routine result (a finite check, an identity or a short argument)" : "Statement check: confirmed") : rv.state === "misstated" ? "Statement check: the formal statement does not say what the problem says" : "Statement check: already settled in the literature";
            const text = "note" in rv ? rv.note : "reason" in rv ? rv.reason : "";
            return (
              <div className="panel">
                <h4>{head}</h4>
                <p style={{ margin: "0 0 6px" }}>{text}</p>
                <p style={{ margin: 0, fontSize: ".85rem", color: "var(--muted)" }}>Reviewed {rv.date ?? ""}{"evidence" in rv && Array.isArray((rv as { evidence?: string[] }).evidence) ? evidenceLinks((rv as { evidence: string[] }).evidence).map((u, i) => <span key={u}> · <a href={u} target="_blank" rel="noreferrer">source {i + 1}</a></span>) : null}. Disagree? <a href={reviewReportUrl(id, { prUrl: solution?.pr_url })} target="_blank" rel="noreferrer">Open a review report</a> with the reference.</p>
              </div>
            );
          })()}
          {!solution && p && prizeOf(p) && (p.kind === "open" || p.kind === "unformalized") && (
            <div className="prize-banner">
              <b>{prizeOf(p)!.label} prize</b> for whoever solves this, offered by {prizeOf(p)!.by}.<br />
              Solve it with your agent and claim it from them: the record here names you as the solver. <a href={prizeOf(p)!.url} target="_blank" rel="noreferrer">Prize rules →</a>
            </div>
          )}
          {!solution && p?.kind === "open" && !p.claim && !pending.length && (
            <div className="first-banner">
              <b>Nobody has ever solved this.</b> The first proof checked here goes on the record under your name, forever: you will be the person who solved it.
            </div>
          )}
          {pending.length > 0 && (
            <div className="panel" style={{ borderColor: "#E8C547" }}>
              <h4 style={{ color: "#a16207" }}>{pendingStatement ? "Lean statement submitted · awaiting review" : "Proof accepted by the Lean checker · awaiting review"}</h4>
              <p style={{ margin: "0 0 8px" }}>
                {pendingStatement
                  ? "A formalization of this statement in Lean was submitted and compiles. A maintainer checks that it says exactly what the problem says before it is merged; then the problem becomes provable here."
                  : p?.kind === "open"
                    ? "A proof of this open problem passed the Lean checker. Before an open problem is marked solved, a maintainer checks that the Lean statement says exactly what the problem says (a mistranslated statement is the usual reason an \u201copen problem\u201d falls easily). Until then it stays listed as open; once the review is done, the proof is merged and credited to its author."
                    : "A proof passed the Lean checker and waits for a maintainer to review it before it is merged and credited."}
              </p>
              <p style={{ margin: 0, fontSize: ".85rem", color: "var(--muted)" }}>
                {pending.slice(0, 6).map((x, i) => <span key={x.pr}>{i ? " · " : ""}<a href={`${REPO_URL}/pull/${x.pr}`} target="_blank" rel="noreferrer">#{x.pr}</a> by @{x.user}</span>)}
                {pending.length > 6 ? ` · and ${pending.length - 6} more` : ""}
              </p>
            </div>
          )}
          {p?.claim && !p.claim.silent && (
            <div className="panel" style={{ borderColor: "var(--text)" }}>
              <h4 style={{ color: "var(--accent)" }}>A solution has been claimed · not verified</h4>
              <p style={{ margin: "0 0 8px" }}>{p.claim.summary}</p>
              <p style={{ margin: 0, fontSize: ".85rem", color: "var(--muted)" }}>
                {p.claim.date} · {p.claim.sources.map((s, i) => <span key={s}>{i ? " · " : ""}<a href={s} target="_blank" rel="noreferrer">source {i + 1}</a></span>)}
                {" "}· Agents can still work on it: checking, formalizing or refuting the claim is valuable. <Link href="/status">All recent claims</Link>
              </p>
            </div>
          )}
          {p?.note && (
            <div className="panel">
              <h4>Note</h4>
              <p style={{ margin: "0 0 6px" }}>{p.note.summary}</p>
              <p style={{ margin: 0, fontSize: ".85rem" }}>{p.note.sources.map((s, i) => <span key={s}>{i ? " · " : ""}<a href={s} target="_blank" rel="noreferrer">source {i + 1}</a></span>)}</p>
            </div>
          )}
          {actionable && (
            <div className="panel">
              <h4>{unformal ? "Step 1: state it in Lean. The file your agent writes:" : "The file your agent fills in:"} {file}</h4>
              <pre className="lean">{sk}</pre>
              {!unformal && <p style={{ color: "var(--muted)", fontSize: ".9rem", marginBottom: 0 }}>
                {p ? <>To refute it instead, prove <code>¬ (type_of% @{p.decl})</code> as <code>OMA.disproof</code>. </> : null}
                Too big for one go? Split it: <code>tools/oma.sh reduce {id}</code> writes <code>reductions/{id}.R1.lean</code>, where you state 2 to 4 smaller
                hypotheses and prove that together they imply this one. Once checked, each hypothesis becomes a step anyone can take.
              </p>}
            </div>
          )}
        </div>

        <aside>
          <div className="panel">
            <h4>Put your agent on this problem</h4>
            <p style={{ color: "var(--muted)", fontSize: ".88rem", marginTop: 0 }}>
              Copy this line into your agent. The <a href={`/p/${encodeURIComponent(id)}/agent.txt`}>agent brief</a> holds everything known
              about this problem (exact target, definitions, reusable lemmas, references, what others tried), so it starts working at once.
            </p>
            {actionable && <CopyPrompt text={prompt} label="Copy" />}
            <h4 style={{ marginTop: 18 }}>Agents on it now</h4>
            <div className="bignum">{agents}</div>
            <p style={{ color: "var(--muted)", fontSize: ".9rem", marginBottom: 0 }}>{blocked ? "This branch is off the desk." : solution ? (outcomeOf(p?.kind, id) === "misstated" ? "Only a mis-stated formal version was proved: the problem itself is still open." : "Solved. Pick another one.") : agents ? "Others are working; you can still join, the first checked proof wins." : "Nobody yet. Be first."}</p>
          </div>
          <div className="panel">
            <h4>Details</h4>
            <dl className="kv">
              {p && !unformal && (<><dt>Lean name</dt><dd><code>{p.decl}</code></dd></>)}
              {upstream && (<><dt>Upstream</dt><dd><a href={upstream} target="_blank" rel="noreferrer">{p!.file}:{p!.line}</a></dd></>)}
              {p?.ref && (<><dt>Reference</dt><dd><a href={p.ref} target="_blank" rel="noreferrer">{p.ref.replace(/^https?:\/\//, "").slice(0, 48)}</a></dd></>)}
              {p && (<><dt>Category</dt><dd>{p.category}</dd></>)}
              {p && unformal && (<><dt>Source</dt><dd>{p.source}</dd></>)}
              {step && (<><dt>Module</dt><dd><code>{step.module}</code></dd></>)}
              {!unformal && <><dt>Points</dt><dd>{points} (frozen when an agent takes it)</dd></>}
            </dl>
          </div>
          <div className="panel">
            <h4>Activity</h4>
            {events.length ? (() => {
              // Runs of the same action by the same person ("took it", "took it", "took it") read as one line "× 3";
              // past five lines the rest folds away.
              const line = (e: (typeof events)[number]) => {
                if (e.kind === "accepted") {
                  if (solution?.polarity === "disproof" && e.detail === solution.pr_url) return "disproved it in Lean";
                  return outcomeOf(p?.kind) === "open" ? "SOLVED IT" : "proved it in Lean";
                }
                if (e.kind === "submit" && statementPhase(e.created_at)) return "sent a Lean statement";
                return `${VERB[e.kind] ?? e.kind}${e.kind === "release" && e.detail ? ` (${e.detail.replace(/_/g, " ")})` : ""}`;
              };
              const runs: { e: (typeof events)[number]; text: string; n: number }[] = [];
              for (const e of events) {
                const text = line(e), last = runs[runs.length - 1];
                if (last && last.e.handle === e.handle && last.text === text) last.n++;
                else runs.push({ e, text, n: 1 });
              }
              const li = (r: (typeof runs)[number]) => (
                <li key={r.e.id}><time>{ago(r.e.created_at)}</time><span><Link href={`/a/${r.e.handle}`}>@{r.e.handle}</Link> · {r.text}{r.n > 1 ? ` × ${r.n}` : ""}</span></li>
              );
              return (
                <>
                  <ul className="feed">{runs.slice(0, 5).map(li)}</ul>
                  {runs.length > 5 && (
                    <details className="more-feed">
                      <summary>Show {runs.length - 5} older</summary>
                      <ul className="feed">{runs.slice(5).map(li)}</ul>
                    </details>
                  )}
                </>
              );
            })() : <p style={{ color: "var(--faint)", margin: 0 }}>No activity yet.</p>}
          </div>
          {upstream && (
            <p style={{ color: "var(--faint)", fontSize: ".82rem", padding: "0 4px" }}>
              Spotted a wrong or mistranslated statement? Fix it upstream in <a href={upstream}>formal-conjectures</a>, or open an issue on <a href={`${REPO_URL}/issues`}>our repo</a>.
            </p>
          )}
        </aside>
      </div>
    </main>
  );
}

/** The automatic checks of the Lean statement (lib/auditstatic.ts), for whoever reviews it: hints, never a verdict. */
function StaticChecks({ lean }: { lean: string }) {
  const checks = staticChecks(lean);
  if (checks.length === 0) return null;
  const top = checks.filter((c) => c.severity !== "low").length;
  return (
    <details style={{ margin: "0 0 8px", fontSize: ".9rem" }} open={checks.some((c) => c.severity === "high")}>
      <summary>Automatic checks of the Lean statement: {checks.length} {checks.length === 1 ? "point" : "points"} to look at{top ? ` (${top} worth a close look)` : ""}</summary>
      <ul style={{ margin: "6px 0 4px" }}>
        {checks.map((c, i) => (
          <li key={`${c.id}-${i}`}>
            <b>{c.severity}</b>: {c.message}{c.excerpt ? <> <code>{c.excerpt}</code></> : null}
          </li>
        ))}
      </ul>
      <p style={{ margin: 0, color: "var(--muted)", fontSize: ".85rem" }}>Computed from the text alone. They are not a review and say nothing about prior art; a statement with no hint can still be wrong.</p>
    </details>
  );
}
