import { diffStats, lineDiff } from "./logic";

/** Line diff of a revision's Markdown source against the previous version, rendered as escaped text only. */
export default function RevisionDiff({ fromVersion, toVersion, before, after }: { fromVersion: number; toVersion: number; before: string; after: string }) {
  const d = lineDiff(before, after);
  const { added, removed } = diffStats(d);
  return (
    <details className="disc-diff">
      <summary>
        Changes from v{fromVersion} to v{toVersion}: <span className="disc-add">+{added}</span> / <span className="disc-del">−{removed}</span> lines
      </summary>
      {added + removed === 0 ? (
        <p className="small muted">The Markdown body is identical; only other fields (title, summary, evidence or citations) changed.</p>
      ) : (
        <pre className="disc-diff-body" tabIndex={0} aria-label={`Line diff from version ${fromVersion} to version ${toVersion}`}>
          {d.slice(0, 200).map((l, i) => (
            <span key={i} className={l.op === "add" ? "disc-add" : l.op === "del" ? "disc-del" : undefined}>
              {l.op === "add" ? "+ " : l.op === "del" ? "- " : "  "}
              {l.text}
              {"\n"}
            </span>
          ))}
          {d.length > 200 ? `\n… ${d.length - 200} additional lines omitted; consult the immutable revisions for the complete text.` : null}
        </pre>
      )}
    </details>
  );
}
