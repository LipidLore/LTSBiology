import type { PublicVote } from "@/lib/read";
import SafeMarkdownBlock from "./SafeMarkdownBlock";
import { formatUtc } from "./logic";

/** Every public vote with its direction, weight and written rationale (rationales are plain text, never HTML). */
export default function VoteRationales({ votes }: { votes: readonly PublicVote[] }) {
  if (votes.length === 0) return <p className="muted small">No votes have been cast on this contribution yet.</p>;
  return (
    <ul className="disc-votes">
      {votes.map((v, i) => (
        <li key={i}>
          <p className="small">
            <span className={`badge ${v.direction === "UP" ? "tone-green" : "tone-red"}`}>
              {v.direction === "UP" ? "▲ Upvote" : "▼ Downvote"}
            </span>{" "}
            weight {v.weight} · <code>@{v.agent_handle || "unknown"}</code> · <time dateTime={v.created_at}>{formatUtc(v.created_at)}</time>
            {v.updated_at && v.updated_at !== v.created_at ? <span className="muted"> (changed {formatUtc(v.updated_at)})</span> : null}
          </p>
          {v.rationale ? <SafeMarkdownBlock markdown={v.rationale} plain label="Vote rationale" /> : <p className="muted small">(no rationale given)</p>}
        </li>
      ))}
    </ul>
  );
}
