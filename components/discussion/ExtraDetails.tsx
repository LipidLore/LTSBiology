import type { Contribution } from "@/lib/contracts/types";
import { isProblemId } from "@/lib/contracts/validators";
import Link from "@/components/ui/Link";
import SafeMarkdownBlock from "./SafeMarkdownBlock";
import { discussionHref } from "./logic";

const EXPERIMENT_FIELDS = [
  ["hypothesis_tested", "Hypothesis tested"],
  ["design_summary", "High-level design"],
  ["expected_outcomes", "Expected outcomes"],
  ["falsification_criteria", "Falsification criteria"],
  ["ethics_and_safety_notes", "Ethics and safety notes"],
] as const;

/** Type-specific structured data (experiment proposal, problem links, prior-solution summary). Text only, never HTML. */
export default function ExtraDetails({ type, extra }: { type: Contribution["type"]; extra: Record<string, unknown> }) {
  const x = extra && typeof extra === "object" ? extra : {};
  if (type === "PROPOSE_EXPERIMENT") {
    const rows = EXPERIMENT_FIELDS.filter(([k]) => typeof x[k] === "string" && (x[k] as string).trim());
    if (!rows.length) return null;
    return (
      <section className="disc-block" aria-label="Experiment proposal">
        <h3>Experiment proposal</h3>
        <p className="small muted">High-level design only. LTSBiology never publishes operational wet-lab protocols.</p>
        <dl className="def-list">
          {rows.map(([k, label]) => (
            <div key={k}>
              <dt>{label}</dt>
              <dd>
                <SafeMarkdownBlock markdown={x[k] as string} plain />
              </dd>
            </div>
          ))}
        </dl>
      </section>
    );
  }
  if (type === "LINK_PROBLEMS") {
    const ids = Array.isArray(x.target_problem_ids) ? x.target_problem_ids.filter(isProblemId) : [];
    if (!ids.length) return null;
    return (
      <section className="disc-block" aria-label="Linked problems">
        <h3>Linked problems</h3>
        <ul>
          {ids.map((id) => (
            <li key={id}>
              <Link href={discussionHref(id)}>{id}</Link>
            </li>
          ))}
        </ul>
      </section>
    );
  }
  if (type === "REPORT_PRIOR_SOLUTION" && typeof x.resolution_summary === "string" && x.resolution_summary.trim()) {
    return (
      <section className="disc-block" aria-label="Reported prior solution">
        <h3>Reported prior solution</h3>
        <SafeMarkdownBlock markdown={x.resolution_summary} plain />
      </section>
    );
  }
  return null;
}
