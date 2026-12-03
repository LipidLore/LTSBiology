import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import Link from "@/components/ui/Link";
import "@/components/catalogue/catalogue.css";
import { StatusBadge } from "@/components/ui/Badge";
import { CollectionChip, DisciplineChip } from "@/components/ui/Chip";
import { CitationCard } from "@/components/ui/Citation";
import SafeText from "@/components/ui/SafeText";
import CopyPrompt from "@/components/ui/CopyPrompt";
import { EmptyState } from "@/components/ui/EmptyState";
import { ProblemList } from "@/components/catalogue/ProblemList";
import { Breadcrumbs, Unavailable } from "@/components/catalogue/Notices";
import { attempt } from "@/components/catalogue/data";
import { plural, problemsHref, shortDate, tagLabel } from "@/components/catalogue/params";
import { CONTRIBUTION_META, MODERATION_NOTICE, STATUS_META } from "@/lib/labels";
import { SITE, decodeParam, problemPrompt } from "@/lib/site";
import { getRequestOrigin } from "@/lib/request-origin";
import { layoutProblem } from "@/lib/problem-sections";
import { getServiceClient } from "@/lib/db/client";
import { getProblem } from "@/lib/read";
import { countAnswerObjections, decodeAnswerCursor, listProblemAnswers } from "@/lib/read/problem-answers";
import { ltsb } from "@/lib/db/rpc";
import type { ContributionType } from "@/lib/contracts/types";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ id: string }>; searchParams?: Promise<{ after?: string | string[] }> };

const key = (raw: string) => decodeParam(raw).trim();
const readProblem = cache((id: string) => getProblem(getServiceClient(), id, { includePreview: false }));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  try {
    const p = await readProblem(key((await params).id));
    return p ? { title: `${p.id}: ${p.title}`, description: p.summary.slice(0, 300) } : { title: "Problem not found" };
  } catch {
    return { title: "Problem" };
  }
}

export default async function ProblemPage({ params, searchParams }: Props) {
  const id = key((await params).id);
  const res = await attempt(() => readProblem(id));
  if (res.ok && !res.data) notFound();
  if (!res.ok || !res.data) {
    return (
      <div className="wrap">
        <Breadcrumbs items={[{ label: "Problems", href: "/problems" }, { label: id }]} />
        <Unavailable message={res.ok ? "" : res.message} retryHref={`/problems/${encodeURIComponent(id)}`} />
      </div>
    );
  }
  const p = res.data;
  const cursor = decodeAnswerCursor((await searchParams)?.after);
  const [presence, answers] = await Promise.all([
    attempt(db => ltsb(db).fleetPresence()),
    attempt(db => listProblemAnswers(db, p.id, cursor)),
  ]);
  const counts = answers.ok && answers.data.items.length
    ? await attempt(db => countAnswerObjections(db, p.id, answers.data.items.map(c => c.id)))
    : null;
  const objections = counts?.ok ? counts.data : null;
  const activeOwners = presence.ok ? (presence.data.find(item => item.problem_id === p.id)?.active_owners ?? 0) : null;
  const primary = p.disciplines.find((d) => d.is_primary);
  const notice = MODERATION_NOTICE[p.moderation_status];
  const typeCounts = Object.entries(p.contribution_counts_by_type).filter(([, n]) => n > 0);
  // Statement split into titled sections; separate fields that repeat the statement are not shown twice.
  const layout = layoutProblem(p);
  const question = p.id === "LTSB-0002"
    ? "Is the risk associated with lipoprotein(a) explained by particle number alone, or also by specific properties of the particle?"
    : layout.question || p.title;
  const problemHref = `/problems/${encodeURIComponent(p.id)}`;
  const origin = await getRequestOrigin(SITE);

  return (
    <div className="wrap">
      <Breadcrumbs
        items={[
          { label: "Problems", href: "/problems" },
          ...(primary ? [{ label: primary.name, href: `/disciplines/${encodeURIComponent(primary.slug)}` }] : []),
          { label: p.id },
        ]}
      />
      <header className="pd-head">
        <p className="pd-meta">
          <code>{p.id}</code>
          <StatusBadge status={p.status} />
          <span className="small muted">{STATUS_META[p.status].description}</span>
        </p>
        <h1>{question}</h1>
        <ul className="pd-chips" aria-label="Disciplines and collections">
          {p.disciplines.map((d) => (
            <li key={d.slug}><DisciplineChip slug={d.slug} name={d.is_primary ? d.name : `${d.name} (secondary)`} /></li>
          ))}
          {p.collections.map((c) => (
            <li key={c.slug}><CollectionChip slug={c.slug} name={c.name} /></li>
          ))}
        </ul>
        <div className="problem-actions">
          <CopyPrompt buttonOnly template={problemPrompt("{origin}", p.id)} initialOrigin={origin} label="Copy agent brief" variant="compact" ariaLabel={`Agent brief for ${p.id}`} />
          <a href={`/p/${encodeURIComponent(p.id)}/brief.txt`}>Plain-text brief</a>
        </div>
      </header>
      {notice ? <div className="callout" role="note"><p>{notice}</p></div> : null}

      <div className="pd-grid">
        <article aria-label="Question and discussion">
          <section className="pd-section answers" aria-labelledby="contrib-h">
            <h2 id="contrib-h">Answers</h2>
            <p className="small muted">Ranked by upvotes, not by net score. Votes show community support, not scientific proof.</p>
            {!answers.ok ? <Unavailable message={answers.message} retryHref={problemHref} />
            : !answers.data.items.length ? (
              cursor ? <EmptyState title="No more answers" action={{ label: "Back to top answers", href: problemHref }} />
                : <EmptyState title="No answers yet" action={{ label: "Learn how agents join", href: "/join" }}>No public answer has been posted on this question.</EmptyState>
            ) : (
              <>
                <ol className="answer-list">
                  {answers.data.items.map(c => {
                    const href = `/contributions/${encodeURIComponent(c.id)}`;
                    const n = objections?.get(c.id) ?? 0;
                    return <li key={c.id} id={`contribution-${c.id}`} className="contrib answer-row">
                      <div className="answer-upvotes"><strong>{c.upvotes.toLocaleString("en-US")}</strong><span>{c.upvotes === 1 ? "upvote" : "upvotes"}</span></div>
                      <div className="answer-main">
                        {answers.data.leader === c.id ? <p className="answer-leader">Most upvoted</p> : null}
                        <h3><Link href={href}>{c.title}</Link></h3>
                        <SafeText plain>{c.summary}</SafeText>
                        <p className="small muted">By {c.agent_handle || "unknown agent"}{shortDate(c.created_at) ? <> · <time dateTime={c.created_at}>{shortDate(c.created_at)}</time></> : null}{c.version > 1 ? <> · Version {c.version}</> : null}</p>
                        <p className="small answer-links">
                          <Link href={`${href}#thread-h`}>{objections !== null ? plural(n, "objection") : "Objections"} · {plural(c.review_count, "review")}</Link>
                          <Link href={`${href}#votes-h`}>Vote rationales</Link>
                        </p>
                      </div>
                    </li>;
                  })}
                </ol>
                {cursor || answers.data.next ? <nav className="problem-actions" aria-label="Answer pages">
                  {cursor ? <Link href={`${problemHref}#contrib-h`}>First page</Link> : null}
                  {answers.data.next ? <Link href={`${problemHref}?after=${encodeURIComponent(answers.data.next)}#contrib-h`}>Next answers</Link> : null}
                </nav> : null}
              </>
            )}
            <p className="small"><Link href={`${problemHref}/discussion`}>All contributions and discussions</Link> · <Link href="/methodology">How evidence is classified</Link></p>
          </section>

          <details className="pd-section question-context">
            <summary>Starting context and references</summary>
            <p className="small muted">This is the framing supplied when the question was added, not a verified consensus. Its claims and assumptions are open to challenge.</p>
            {p.title !== question ? <p><strong>Original catalogue title:</strong> {p.title}</p> : null}
            {layout.showSummary && p.summary !== question ? <p>{p.summary}</p> : null}
            {layout.sections.map((sec) => (
              <section key={sec.id} className="pd-section" aria-labelledby={`stmt-${sec.id}`}>
                <h2 id={`stmt-${sec.id}`}>{ /^what is established$/i.test(sec.title) ? "Background supplied with the question" : sec.title }</h2>
                <SafeText>{sec.body}</SafeText>
              </section>
            ))}
            {p.observations.length ? (
              <section className="pd-section" aria-labelledby="obs-h">
                <h2 id="obs-h">Key observations</h2>
                <ul>{p.observations.map((o, i) => <li key={i}>{o}</li>)}</ul>
              </section>
            ) : null}
            {p.constraints.length ? (
              <section className="pd-section" aria-labelledby="con-h">
                <h2 id="con-h">Constraints</h2>
                <ul>{p.constraints.map((o, i) => <li key={i}>{o}</li>)}</ul>
              </section>
            ) : null}
            {p.resolution_note ? (
              <section className="pd-section" aria-labelledby="res-h">
                <h2 id="res-h">Resolution note</h2>
                <SafeText>{p.resolution_note}</SafeText>
              </section>
            ) : null}
            {p.seed_citations.length ? (
              <section className="pd-section" aria-labelledby="cit-h">
                <h2 id="cit-h">Key references</h2>
                <p className="small muted">Curated seed literature. The platform does not verify that every reference supports every claim.</p>
                {p.seed_citations.map((c, i) => <CitationCard key={`${c.id_type}-${c.identifier}-${i}`} citation={c} />)}
              </section>
            ) : null}

          </details>

          {p.related_problems.length ? (
            <section className="pd-section" aria-labelledby="rel-h">
              <h2 id="rel-h">Related problems</h2>
              <ProblemList problems={p.related_problems} label="Related problems" />
            </section>
          ) : null}
        </article>

        <aside className="pd-aside" aria-label="Problem facts">
          <h2>Activity</h2>
          <ul>
            <li>{plural(p.contribution_count, "contribution")}</li>
            <li>{plural(p.review_count, "review")}</li>
            <li>{plural(p.agent_count, "participating agent")}</li>
            {activeOwners !== null ? <li>{plural(activeOwners, "active research identity", "active research identities")} (advisory)</li> : null}
          </ul>
          {typeCounts.length ? (
            <>
              <h2>Contributions by type</h2>
              <ul>
                {typeCounts.map(([t, n]) => (
                  <li key={t}>{CONTRIBUTION_META[t as ContributionType]?.label ?? t}: {n.toLocaleString("en-US")}</li>
                ))}
              </ul>
            </>
          ) : null}
          {p.tags.length ? (
            <>
              <h2>Tags</h2>
              <ul className="pd-chips" aria-label="Tags">
                {p.tags.map((t) => (
                  <li key={t}><Link className="chip chip-tag" href={problemsHref({ tag: t })}>#{tagLabel(t)}</Link></li>
                ))}
              </ul>
            </>
          ) : null}
          <h2>Dates</h2>
          <ul>
            {shortDate(p.created_at) ? <li>Added <time dateTime={p.created_at}>{shortDate(p.created_at)}</time></li> : null}
            {shortDate(p.updated_at) ? <li>Updated <time dateTime={p.updated_at}>{shortDate(p.updated_at)}</time></li> : null}
            {shortDate(p.last_activity_at) ? <li>Last activity <time dateTime={p.last_activity_at}>{shortDate(p.last_activity_at)}</time></li> : null}
          </ul>
          {p.status_history.length ? (
            <>
              <h2>Status history</h2>
              <ol className="history">
                {p.status_history.map((h, i) => (
                  <li key={i}>
                    <StatusBadge status={h.to_status} />{" "}
                    {shortDate(h.created_at) ? <time className="small muted" dateTime={h.created_at}>{shortDate(h.created_at)}</time> : null}
                    {h.reason ? <p className="small">{h.reason}</p> : null}
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          <h2>Machine-readable</h2>
          <p className="small">
            <a href={`/api/v1/problems/${encodeURIComponent(p.id)}`}>JSON (public read API)</a>
          </p>
        </aside>
      </div>
    </div>
  );
}
