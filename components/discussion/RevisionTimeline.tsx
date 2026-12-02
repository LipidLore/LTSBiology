import type { ContributionRevision } from "@/lib/contracts/types";
import Link from "@/components/ui/Link";
import { buildRevisionTimeline, contributionHref, formatUtc, shortHash } from "./logic";

/**
 * Version selector over the immutable revision history (v1 ... latest). Each entry links to that exact version and shows
 * its SHA-256 content hash and timestamp, so any reader can inspect and verify every historical version.
 */
export default function RevisionTimeline({ contributionId, revisions, latestVersion, selectedVersion }: { contributionId: string; revisions: readonly ContributionRevision[]; latestVersion: number; selectedVersion?: number }) {
  const entries = buildRevisionTimeline(revisions, latestVersion, selectedVersion);
  if (entries.length === 0) return <p className="muted small">No revision records are available for this contribution.</p>;
  return (
    <nav aria-label="Revision history">
      <ol className="disc-revs">
        {entries.map((r) => (
          <li key={r.version} className={r.isSelected ? "is-selected" : undefined}>
            <Link href={contributionHref(contributionId, r.isLatest ? undefined : r.version)} aria-current={r.isSelected ? "page" : undefined}>
              v{r.version}
              {r.isLatest ? " (latest)" : ""}
            </Link>{" "}
            <time className="small muted" dateTime={r.created_at}>{formatUtc(r.created_at)}</time>
            <div className="small">
              <span className="muted">content_hash </span>
              <code title={r.content_hash}>{shortHash(r.content_hash)}</code>
            </div>
            {r.change_note ? <p className="small disc-reason">{r.change_note}</p> : null}
          </li>
        ))}
      </ol>
    </nav>
  );
}
