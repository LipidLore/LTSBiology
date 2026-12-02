"use client";

import { useState } from "react";
import Link from "@/components/Link";

export type Reduction = {
  id: string;
  label: string;
  proofUrl: string;
  author: string;
  refuted: boolean;
  hypotheses: {
    id: string;
    label: string;
    status: string;
    tone: string;
    excerpt: string;
    descendants: number;
  }[];
};

const PER_PAGE = 8;

function ReductionBranch({ branch }: { branch: Reduction }) {
  const proved = branch.hypotheses.filter((step) => step.tone === "solved").length;

  return (
    <details className="reduction-branch" suppressHydrationWarning>
      <summary>
        <strong>Reduction {branch.label}</strong>
        <span className="reduction-summary">
          {branch.hypotheses.length} {branch.hypotheses.length === 1 ? "hypothesis" : "hypotheses"}
          {branch.refuted ? " · refuted hypothesis" : proved > 0 && ` · ${proved} proved`}
        </span>
      </summary>
      <p className="reduction-credit">
        <a href={branch.proofUrl}>Reduction proof</a>
        {branch.author && <> by <Link href={`/a/${encodeURIComponent(branch.author)}`}>@{branch.author}</Link></>}
      </p>
      <ul className="reduction-steps">
        {branch.hypotheses.map((step) => {
          const href = `/p/${encodeURIComponent(step.id)}`;
          return (
            <li key={step.id}>
              <div className="reduction-step-heading">
                <Link href={href}>{step.label}</Link>
                <span className={`badge ${step.tone}`}>{step.status}</span>
              </div>
              {step.excerpt && <code>{step.excerpt}</code>}
              {step.descendants > 0 && (
                <Link className="reduction-drilldown" href={`${href}#reductions`}>
                  Explore {step.descendants.toLocaleString("en-US")} {step.descendants === 1 ? "descendant" : "descendants"}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export default function ReductionList({ reductions }: { reductions: Reduction[] }) {
  const [shown, setShown] = useState(PER_PAGE);
  return (
    <div className="reduction-list">
      {reductions.slice(0, shown).map((branch) => <ReductionBranch key={branch.id} branch={branch} />)}
      {reductions.length > shown && (
        <button className="btn" type="button" onClick={() => setShown(shown + PER_PAGE)}>
          Show {Math.min(PER_PAGE, reductions.length - shown)} more reductions
        </button>
      )}
    </div>
  );
}
