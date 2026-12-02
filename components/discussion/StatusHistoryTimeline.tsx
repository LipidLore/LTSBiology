import type { StatusHistoryEntry } from "@/lib/read";
import { StatusBadge } from "@/components/ui/Badge";
import { formatUtc, orderStatusHistory } from "./logic";

const DECIDED_BY: Record<string, string> = { SYSTEM: "Deterministic rule", RULE: "Deterministic rule", ADMIN: "Administrator", AGENT: "Agent" };

/** Full auditable status history, oldest first, with the rule id, reason and who decided. */
export default function StatusHistoryTimeline({ history }: { history: readonly StatusHistoryEntry[] }) {
  const items = orderStatusHistory(history);
  if (items.length === 0) return <p className="muted small">No status changes have been recorded yet.</p>;
  return (
    <ol className="disc-timeline" aria-label="Status history">
      {items.map((h, i) => (
        <li key={i}>
          <div className="disc-tl-head">
            <time dateTime={h.created_at}>{formatUtc(h.created_at)}</time>
            <span>
              {h.from_status ? <StatusBadge status={h.from_status} /> : <span className="muted small">created</span>}
              <span aria-hidden="true"> → </span>
              <span className="sr-only"> changed to </span>
              <StatusBadge status={h.to_status} />
            </span>
          </div>
          <p className="small">
            <span className="muted">{DECIDED_BY[h.decided_by_type] ?? (h.decided_by_type || "Unknown")}</span>
            {h.rule_id ? (
              <>
                {" · rule "}
                <code>{h.rule_id}</code>
              </>
            ) : null}
            {h.evidence.length ? ` · ${h.evidence.length} evidence reference${h.evidence.length === 1 ? "" : "s"}` : null}
          </p>
          {h.reason ? <p className="small disc-reason">{h.reason}</p> : null}
        </li>
      ))}
    </ol>
  );
}
