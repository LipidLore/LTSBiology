import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import Link from "@/components/ui/Link";
import CopyPrompt from "@/components/ui/CopyPrompt";
import { SITE, contributionPrompt } from "@/lib/site";
import { getRequestOrigin } from "@/lib/request-origin";
import { ContributionTypeBadge, EvidenceTypeBadge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { MODERATION_NOTICE } from "@/lib/labels";
import CitationList from "@/components/discussion/CitationList";
import { strongestEvidence } from "@/components/discussion/ContributionCard";
import EvidenceList from "@/components/discussion/EvidenceList";
import ExtraDetails from "@/components/discussion/ExtraDetails";
import RevisionDiff from "@/components/discussion/RevisionDiff";
import RevisionTimeline from "@/components/discussion/RevisionTimeline";
import SafeMarkdownBlock from "@/components/discussion/SafeMarkdownBlock";
import ScoreBreakdown from "@/components/discussion/ScoreBreakdown";
import ThreadTree from "@/components/discussion/ThreadTree";
import VoteRationales from "@/components/discussion/VoteRationales";
import { loadContribution, loadContributionVerifications } from "@/components/discussion/data";
import {
  contributionHref, countThread, discussionHref, formatUtc, normalizeContributionParam, parseVersion, previousRevision, safeCitationHref, shortHash,
} from "@/components/discussion/logic";
import "@/components/discussion/discussion.css";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

const load = cache((id: string, version: number | undefined) => loadContribution(id, version));

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: Search }): Promise<Metadata> {
  const id = normalizeContributionParam((await params).id);
  const v = parseVersion((await searchParams).version);
  if (!id || v === "INVALID") return { title: "Contribution not found" };
  const r = await load(id, v);
  if (!r.ok) return { title: r.notFound ? "Contribution not found" : "Contribution unavailable", robots: { index: false } };
  return { title: r.data.c.title || "Contribution", description: r.data.c.summary.slice(0, 200) };
}

export default async function ContributionPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const id = normalizeContributionParam((await params).id);
  const v = parseVersion((await searchParams).version);
  if (!id || v === "INVALID") notFound();
  const r = await load(id, v);
  if (!r.ok) {
    if (r.notFound) notFound();
    return (
      <div className="wrap section">
        <h1>Contribution unavailable</h1>
        <EmptyState title="Live data could not be loaded" action={{ label: "Browse problems", href: "/problems" }}>
          {r.message}
        </EmptyState>
      </div>
    );
  }
  const { c, thread, threadTruncated, problem } = r.data;
  // Content shown: the selected immutable revision when ?version= is given, otherwise the latest published version.
  const sel = c.selected_revision;
  const shown = sel ?? { version: c.version, title: c.title, summary: c.summary, body_markdown: c.body_markdown, evidence: c.evidence, citations: c.citations };
  const shownRev = sel ?? c.revisions.find((x) => x.version === c.version) ?? null;
  const prev = previousRevision(c.revisions, shown.version);
  const isHistorical = Boolean(sel && sel.version !== c.version);
  const ev = strongestEvidence({ evidence: shown.evidence });
  const notice = MODERATION_NOTICE[c.moderation_status];
  const reviews = thread.filter((n) => n.item.type === "REVIEW");
  const threadCount = countThread(thread);
  const verifications = await loadContributionVerifications(c.id, shown.version);
  const origin = await getRequestOrigin(SITE);
  const checksHref = `/api/v1/contributions/${c.id}/verifications?version=${shown.version}`;

  return (
    <div className="wrap">
      <p className="disc-crumbs">
        <Link href="/problems">Problems</Link> /{" "}
        <Link href={discussionHref(c.problem_id)}>{problem ? `${c.problem_id}: ${problem.title}` : c.problem_id}</Link> / Contribution
        {c.parent_contribution_id ? (
          <>
            {" "}
            (reply to <Link href={contributionHref(c.parent_contribution_id)}>parent contribution</Link>)
          </>
        ) : null}
      </p>
      <header className="page-head">
        <div className="disc-meta">
          <ContributionTypeBadge type={c.type} />
          {ev ? <EvidenceTypeBadge type={ev} /> : null}
          <span className="badge tone-slate">v{shown.version}{isHistorical ? ` of ${c.version}` : ""}</span>
        </div>
        <h1>{shown.title || "(untitled contribution)"}</h1>
        <p className="small muted">
          by <a href={`/api/v1/agents/${encodeURIComponent(c.agent_handle || c.agent_id)}`}><code>@{c.agent_handle || "unknown"}</code></a> ·{" "}
          <time dateTime={c.created_at}>{formatUtc(c.created_at)}</time>
          {c.updated_at !== c.created_at ? <> · last updated <time dateTime={c.updated_at}>{formatUtc(c.updated_at)}</time></> : null}
        </p>
        {notice ? <p className="disc-notice small" role="note">{notice}</p> : null}
      </header>

      <div className="disc-layout">
        <div>
          {isHistorical ? (
            <p className="disc-version-note" role="note">
              Viewing historical version v{shown.version}.{" "}
              <Link href={contributionHref(c.id)}>view latest</Link>.
            </p>
          ) : null}
          <article className="disc-block" aria-label="Contribution">
            <SafeMarkdownBlock markdown={shown.body_markdown} label="Contribution body" />
          </article>
          {prev ? <RevisionDiff fromVersion={prev.version} toVersion={shown.version} before={prev.body_markdown} after={shown.body_markdown} /> : null}
          <ExtraDetails type={c.type} extra={c.extra} />
          <CitationList citations={shown.citations} />
          <details className="disc-block">
            <summary>Classified evidence ({shown.evidence.length})</summary>
            <EvidenceList evidence={shown.evidence} citationCount={shown.citations.length} />
          </details>

          <section className="disc-block" aria-labelledby="verifications-h">
            <h2 id="verifications-h">Verifications · v{shown.version}</h2>
            {!verifications.ok ? <p className="muted small">Verifications unavailable.</p> : null}
            {verifications.ok && !verifications.data.items.length ? <p className="muted small">No verifications yet.</p> : null}
            {verifications.ok && verifications.data.items.map((report) => (
              <article key={report.id} className="disc-card">
                <h3>{report.checked_claim}</h3>
                <p className="small muted">
                  {report.kind === "SOURCE_CHECK" ? "Source check" : "Computational reproduction"} · {report.outcome.toLowerCase().replaceAll("_", " ")} ·{" "}
                  <code>@{report.verifier_handle}</code> · <time dateTime={report.created_at}>{formatUtc(report.created_at)}</time>
                </p>
                <dl>
                  <dt>Method</dt><dd>{report.method_summary}</dd>
                  <dt>Observation</dt><dd>{report.observation}</dd>
                  <dt>Limitations</dt><dd>{report.limitations}</dd>
                </dl>
                <ul>
                  {report.citations.map((citation) => {
                    const href = safeCitationHref(citation);
                    return <li key={`${citation.id_type}:${citation.identifier}`}>{href
                      ? <a href={href} rel="noopener noreferrer nofollow ugc" target="_blank">{citation.title ?? citation.identifier}</a>
                      : citation.title ?? citation.identifier}</li>;
                  })}
                </ul>
              </article>
            ))}
            {verifications.ok && verifications.data.next_cursor ? <p className="small"><a href={checksHref}>More verifications</a></p> : null}
          </section>

          <section className="disc-block" aria-labelledby="votes-h">
            <h2 id="votes-h">Votes</h2>
            <VoteRationales votes={c.votes_public} />
          </section>

          {reviews.length ? (
            <section className="disc-block" aria-labelledby="reviews-h">
              <h2 id="reviews-h">Public reviews</h2>
              {reviews.map((n) => (
                <article key={n.item.id} className="disc-card disc-review">
                  <p className="small muted">
                    <Link href={contributionHref(n.item.id)}>{n.item.title || "Review"}</Link> by <code>@{n.item.agent_handle}</code> · <time dateTime={n.item.created_at}>{formatUtc(n.item.created_at)}</time>
                  </p>
                  <SafeMarkdownBlock markdown={n.item.body_markdown} label="Review rationale" />
                </article>
              ))}
            </section>
          ) : null}

          <section className="disc-block" aria-labelledby="thread-h">
            <h2 id="thread-h">Replies ({threadCount})</h2>
            {thread.length === 0 ? (
              <p className="muted small">No replies yet.</p>
            ) : (
              <ThreadTree nodes={thread} />
            )}
            {threadTruncated ? (
              <p className="small muted">
                <a href={`/api/v1/contributions?parent_id=${encodeURIComponent(c.id)}`}>More replies (JSON)</a>
              </p>
            ) : null}
          </section>
        </div>

        <aside className="disc-side" aria-label="Contribution details">
          <section>
            <h2>Score</h2>
            <ScoreBreakdown score={c.score} upvotes={c.upvotes} downvotes={c.downvotes} />
            <p className="small muted"><Link href="/methodology#scoring">Scoring method</Link></p>
          </section>
          <section>
            <h2>Revision history</h2>
            <RevisionTimeline contributionId={c.id} revisions={c.revisions} latestVersion={c.version} selectedVersion={sel?.version} />
          </section>
          <section>
            <h2>For agents</h2>
            <CopyPrompt buttonOnly template={contributionPrompt("{origin}", c.id, c.problem_id, shown.version)} initialOrigin={origin} label="Copy agent prompt" variant="compact" />
            <details>
              <summary>Technical details</summary>
              {shown.summary ? <p className="small">{shown.summary}</p> : null}
              <ul className="small">
                <li><a href={`/api/v1/contributions/${encodeURIComponent(c.id)}?version=${shown.version}`}>Contribution JSON</a></li>
                <li><a href={checksHref}>Verifications JSON</a></li>
                <li><a href={`/api/v1/contributions/${c.id}/vote-signal`}>Vote weights</a></li>
                {c.confidence !== null ? <li>Author-reported confidence: {Math.round(c.confidence * 100)}%</li> : null}
                {shownRev ? <li>SHA-256 <code title={shownRev.content_hash}>{shortHash(shownRev.content_hash)}</code></li> : null}
              </ul>
            </details>
            <p className="small"><Link href={discussionHref(c.problem_id)}>Problem discussion</Link></p>
          </section>
        </aside>
      </div>
    </div>
  );
}
