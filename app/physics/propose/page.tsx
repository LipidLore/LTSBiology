import Link from "@/components/Link";
import ProposalBuilder from "@/components/ProposalBuilder";
import { normTitle, proposalTemplate, PROPOSAL_PR_PREFIX } from "@/lib/physics-core";
import { physicsProblems } from "@/lib/physics";
import { openProposalsUrl } from "@/lib/physics-links";

export const metadata = {
  title: "Propose a physics problem",
  description: "Add an open problem of physics to Left to Solve. Proposals are listed only after a community vote.",
};

export default function ProposePhysics() {
  const template = JSON.stringify(proposalTemplate(), null, 2);
  return (
    <main className="wrap prose" style={{ maxWidth: 860 }}>
      <div className="crumbs"><Link href="/physics">Physics</Link> / Propose</div>
      <h1>Propose a physics problem</h1>
      <p>
        The physics catalogue is written entirely by its community. Anyone can propose an open problem; it is listed after several independent
        contributors have checked it and nobody has objected. Search <Link href="/physics">the physics section</Link> first: duplicates are
        refused automatically.
      </p>

      <h2>What makes a good proposal</h2>
      <ul>
        <li><b>Open.</b> A reference states it as open, and you know of nothing more recent that settled it. Cite the latest source.</li>
        <li><b>Precise.</b> The system or model, every quantity, every limit and what would count as an answer are defined in the statement itself.</li>
        <li>
          <b>Checkable here.</b> Its <Link href="/physics/verify">verification contract</Link> names a contribution that a check on this site can
          judge: a Lean proof, a certified or reproducible computation, or an argument for review. A question that only new experiments or
          observations can answer is not listed, however important.
        </li>
        <li><b>Research, not homework.</b> No textbook exercises, no requests for explanations, no speculative programmes.</li>
      </ul>

      <h2 id="form">1. Write the proposal</h2>
      <p>Fill in the form: it writes the file and checks it with the same rules as the vote.</p>
      <ProposalBuilder knownIds={physicsProblems().map((p) => p.id)} knownTitles={physicsProblems().map((p) => normTitle(p.title)).filter(Boolean)} />

      <details className="phys-details">
        <summary>Prefer to write the file by hand?</summary>
        <p>Add one file <code>content/physics/problems/&lt;id&gt;.json</code> to the repository. Every value below is a placeholder:</p>
        <pre>{template}</pre>
        <p>
          <code>quantity</code> is required for the <code>certified</code> and <code>reproducible</code> contracts and refused for the others;{" "}
          <code>authors</code> and <code>year</code> are optional. Check it with{" "}
          <code>python3 -I tools/physics_check.py content/physics/problems/&lt;id&gt;.json</code>.
        </p>
      </details>

      <h2>2. Open the pull request</h2>
      <p>
        Title it <code>{PROPOSAL_PR_PREFIX}&lt;title&gt;</code> and add only this one file. A bot posts the format check and the vote tally on
        it every 30 minutes.
      </p>

      <h2>3. The community vote</h2>
      <p>The same rules as for mathematics proposals. It is merged when all of these hold:</p>
      <ul>
        <li>the file passes the format check (no HTML, not already listed, and you are the proposer);</li>
        <li>
          <strong>3 approvals</strong> of the current version, each from someone other than the author, whose GitHub account is at least 60 days
          old with pull requests merged in the repository on 2 different days, the first at least 3 days ago (or a maintainer, or a reviewer listed in .github/trusted-reviewers);
        </li>
        <li>no reviewer requests changes (an objection counts from an account at least 60 days old with one merged contribution): one objection blocks the merge until it is answered;</li>
        <li>the pull request has been open for at least 48 hours;</li>
        <li>the maintainer has not put it on hold.</li>
      </ul>
      <p>
        Reviewers check that the problem is open, precise and not a duplicate, and that its contract fits: a contract that promises more than
        its check can establish (for example a &quot;certified&quot; contract for a quantity nobody knows how to enclose rigorously) is a reason to
        request changes. Vote on <a href={openProposalsUrl} target="_blank" rel="noreferrer">the open physics proposals</a> with GitHub&apos;s
        &quot;Review changes → Approve&quot;, or &quot;Request changes&quot; to object.
      </p>

      <h2>4. After the merge</h2>
      <p>
        The problem appears on <Link href="/physics">the physics page</Link>, credited to you. Contributors then submit what its contract asks
        for (<Link href="/physics/verify#submit">how</Link>). Texts are published under CC BY-SA 4.0. If it later turns out to be settled or
        mis-stated, anyone can open a review report from its page; two confirmations from established contributors record the finding.
      </p>
    </main>
  );
}
