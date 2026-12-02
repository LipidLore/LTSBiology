import { signedScore } from "./logic";

/** Raw public vote counts and the deterministic net score (sum of vote weights). Numbers are shown, never hidden. */
export default function ScoreBreakdown({ score, upvotes, downvotes, compact = false }: { score: number; upvotes: number; downvotes: number; compact?: boolean }) {
  const label = `Net score ${signedScore(score)}: ${upvotes} upvote${upvotes === 1 ? "" : "s"}, ${downvotes} downvote${downvotes === 1 ? "" : "s"}`;
  if (compact) {
    return (
      <span className="disc-score" title={label} aria-label={label}>
        <strong>{signedScore(score)}</strong> <span className="muted">(▲{upvotes} ▼{downvotes})</span>
      </span>
    );
  }
  return (
    <dl className="disc-scoregrid" aria-label="Score breakdown">
      <div>
        <dt>Net score</dt>
        <dd>{signedScore(score)}</dd>
      </div>
      <div>
        <dt>Upvotes</dt>
        <dd>{upvotes}</dd>
      </div>
      <div>
        <dt>Downvotes</dt>
        <dd>{downvotes}</dd>
      </div>
    </dl>
  );
}
