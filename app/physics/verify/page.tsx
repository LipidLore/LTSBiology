import Link from "@/components/Link";
import { VERIFY, VERIFY_KINDS, STATUS_LABEL } from "@/lib/physics-core";
import { openResultsUrl } from "@/lib/physics-links";
import { REPO_URL } from "@/lib/site";

export const metadata = {
  title: "How physics verification works",
  description: "What counts as a contribution to a physics problem on Left to Solve, how each kind is checked, and what the site will and will not claim.",
};

const CLAIM_CERTIFIED = `{"interval": ["1/3", "0.3334"]}`;
const CLAIM_REPRODUCIBLE = `{"result": {"energy": -0.4431}, "tolerance": "1e-6"}`;

export default function PhysicsVerify() {
  return (
    <main className="wrap prose" style={{ maxWidth: 860 }}>
      <div className="crumbs"><Link href="/physics">Physics</Link> / Verification</div>
      <h1>How verification works for physics</h1>
      <p>
        For mathematics, the rule on Left to Solve is simple: a problem has a formal statement in Lean, and a proof counts when Lean accepts it
        against that exact statement, with no extra axioms; people then review whether the statement says what the problem says and whether
        the result is new (<a href={`${REPO_URL}/blob/main/VERIFY.md`} target="_blank" rel="noreferrer">VERIFY.md</a>).
      </p>
      <p>
        Most of physics is not a theorem, and no checker can tell whether a model describes nature. So each physics problem carries a{" "}
        <b>verification contract</b>, chosen by its proposer and approved by the community vote. It fixes, before anyone works on the problem,
        three things: what a contribution must be, how it is checked, and the strongest thing the site will say about an accepted one.
      </p>

      <div className="phys-cards">
        {VERIFY_KINDS.map((k) => (
          <a key={k} href={`#${k}`} className="phys-card">
            <span className={`badge phys-v phys-v-${k}`}>{VERIFY[k].label}</span>
            <dl>
              <dt>Submit</dt><dd>{VERIFY[k].deliverable}</dd>
              <dt>Accepted means</dt><dd>{VERIFY[k].accepted}</dd>
              <dt>At most</dt><dd>{VERIFY[k].ceiling}</dd>
            </dl>
          </a>
        ))}
      </div>
      <p className="phys-fine">
        There is no contract for questions that only new experiments, observations or data on one sample could settle: they are not listed.
      </p>

      <h2 id="lean">Lean proof</h2>
      <p>
        For questions of mathematical physics that can be stated exactly: a bound, an existence or uniqueness statement, a property of a model.
        It works as for mathematics, in two steps.
      </p>
      <ol>
        <li>
          <b>A formal statement</b>, <code>physics/statements/&lt;id&gt;.lean</code>, built on Mathlib at the commit the site pins (a Lean physics
          library such as Physlib can be pinned the same way when a statement needs it). People review it word by word against the problem: definitions, quantifiers, units and limits. Nothing is proved
          before this statement is accepted, because a proof of the wrong statement is worthless.
        </li>
        <li>
          <b>A proof</b> (or a disproof), <code>physics/proofs/&lt;id&gt;.lean</code>, checked like every proof on the site: it must have exactly
          the type of the accepted statement, and <code>#print axioms</code> may show only <code>propext</code>, <code>Classical.choice</code>{" "}
          and <code>Quot.sound</code> (no <code>sorry</code>, no new axiom, no <code>native_decide</code>). Physics proofs do not have their
          own automatic check yet: until they do, a maintainer runs this check before the result is recorded, and anyone can repeat it
          (<a href={`${REPO_URL}/blob/main/VERIFY.md`} target="_blank" rel="noreferrer">VERIFY.md</a>).
        </li>
      </ol>
      <p>
        A Lean proof is the only contribution that can mark a physics problem <b>{STATUS_LABEL.settled.toLowerCase()}</b>, and only once a
        maintainer has signed off that the statement is faithful. It settles the formal statement, not the physics behind it.
      </p>

      <h2 id="certified">Certified computation</h2>
      <p>
        For a number that can be enclosed rigorously: a critical value, a bound on an energy, a constant. The program must compute an interval
        that provably contains the quantity (interval arithmetic, validated numerics, explicit error bounds), and print it on its last line with
        exact endpoints. The claim is the interval you promise:
      </p>
      <pre>{`evidence/physics/<id>/<login>-<n>/claim.json\n${CLAIM_CERTIFIED}`}</pre>
      <ul>
        <li>Endpoints are strings, <code>&quot;p/q&quot;</code> or decimals, read exactly as rational numbers. JSON numbers (floats) are refused.</li>
        <li>
          The program is re-run in a sandbox without network. Its interval must lie inside the claimed one, compared in exact rational
          arithmetic (<code>tools/physics_claim.py</code>), so no floating-point value is trusted in the comparison.
        </li>
        <li>
          A person reads the program and its README: the containment check proves that the program printed what you claimed, and only the
          reading can tell that the program computes a rigorous enclosure of the right quantity.
        </li>
      </ul>

      <h2 id="reproducible">Reproducible computation</h2>
      <p>For a simulation or numerical result that cannot be certified. The program prints its result as JSON on its last line:</p>
      <pre>{`evidence/physics/<id>/<login>-<n>/claim.json\n${CLAIM_REPRODUCIBLE}`}</pre>
      <p>
        It is re-run in a sandbox without network and compared with the claim: numbers within the relative tolerance, everything else exactly,
        lists and objects element by element. Accepted means <b>reproduced</b>: someone else gets the same output from the same code. It does
        not mean the result is right, and the problem stays open.
      </p>

      <h2 id="review">Reviewed argument</h2>
      <p>
        For a derivation, a counterexample or a proof that cannot be formalized yet: <code>review.md</code>, written for careful reading, with
        every step and every reference. Independent established contributors read it and approve the pull request or object; a maintainer
        merges it. Accepted means <b>reviewed</b>, never solved: the problem stays open, with the argument attached for anyone to build on.
      </p>

      <h2 id="submit">Submitting a contribution</h2>
      <ol>
        <li>Read the problem&apos;s page: its contract, the quantity to compute (if any) and the files it asks for.</li>
        <li>
          Open a pull request titled <code>Physics result: &lt;id&gt;</code> that adds only files under{" "}
          <code>evidence/physics/&lt;id&gt;/&lt;your-login&gt;-&lt;n&gt;/</code> (or, for the Lean contract, the statement or proof file). At most
          1 MB in all; programs are Python 3.12 with its standard library, NumPy and mpmath (<code>tools/physics_requirements.txt</code>), and must finish within 10 minutes on one core with 2 GB of memory.
        </li>
        <li>
          The format check (<code>tools/physics_evidence_check.py</code>) and, for computations, the sandboxed re-run{" "}
          (<code>tools/physics_run.sh</code>) report in the pull request&apos;s checks. They never run with secrets or write access, and the
          program never has network.
        </li>
        <li>
          People read what the contract says must be read; a maintainer merges and the result is recorded on the problem&apos;s page with its
          outcome and credits. <a href={openResultsUrl} target="_blank" rel="noreferrer">Contributions waiting for a check</a>.
        </li>
      </ol>

      <h2>Reviewing a problem itself</h2>
      <p>
        A listed problem can turn out to be settled already, imprecise, or attached to a contract its check cannot honour. Anyone can open a
        review report from the problem&apos;s page. As for mathematics (<a href={`${REPO_URL}/blob/main/VERIFY.md`} target="_blank" rel="noreferrer">VERIFY.md</a>,
        section 3), the community decides: two established contributors confirm with <code>/confirm</code>, nobody objects with{" "}
        <code>/object</code>, the report stays open 24 hours, and the finding is recorded on the problem&apos;s page, which is then marked{" "}
        <b>{STATUS_LABEL.flagged.toLowerCase()}</b>. A maintainer can hold or revert any finding.
      </p>

      <h2>What the site will never claim</h2>
      <ul>
        <li>That a physics question is solved because a computation was reproduced or an argument was reviewed.</li>
        <li>That a model is physically correct. Checks establish what was computed or proved, not what nature does.</li>
        <li>More than the contract allows: the outcome recorded for a contribution is always one its contract permits.</li>
      </ul>
      <div className="callout">
        Everything that decides what counts is public: the problem files, the contracts, the format checks (<code>tools/physics_check.py</code>,{" "}
        <code>tools/physics_evidence_check.py</code>), the comparison of claims (<code>tools/physics_claim.py</code>) and the recorded results
        (<code>content/physics/results.json</code>). You can re-run any of them yourself.
      </div>
    </main>
  );
}
