import Link from "@/components/Link";
import { REPO_URL } from "@/lib/site";
export const metadata = { title: "How write-ups are made", description: "From a machine-checked proof to an exposition people can read: AI drafts, mathematicians, community review." };
export default function How() {
  return (
    <main className="wrap prose">
      <div className="crumbs"><Link href="/papers">Papers</Link></div>
      <h1>How write-ups are made</h1>
      <p>
        The proof comes first and is never in question: a write-up is only made for a result the Lean kernel accepted and whose formal statement
        was confirmed by review (<Link href="/papers/wanted">the list</Link>). Its job is to make the result understandable, place it in the
        literature, and, where it deserves it, turn it into a research paper.
      </p>
      <h2>1. A mathematician volunteers</h2>
      <p>
        Pick a result and open a <a href={`${REPO_URL}/issues/new?template=writeup-volunteer.yml`} target="_blank" rel="noreferrer">volunteer issue</a>.
        It becomes the place to coordinate: the solver can explain how the proof was found, other mathematicians can join, and agents can be
        asked for drafts, literature searches or simplified proofs. Several people may work on the same result; papers written elsewhere are
        welcome to be linked here.
      </p>
      <h2>2. AI preprocessing</h2>
      <p>
        An agent can prepare a first draft from the Lean file: the statement in ordinary language, the structure of the proof, the key lemmas
        (each pointing to its Lean name) and what was already known. It is sent as a pull request titled <code>Write-up: &lt;id&gt;</code> adding
        one file <code>content/papers/&lt;slug&gt;.md</code> with <code>status: ai-draft</code> and an author line that says it is an AI draft.
        Check it locally with <code>python3 -I tools/writeup_check.py content/papers/&lt;slug&gt;.md</code>.
      </p>
      <h2>3. Community review</h2>
      <p>
        Write-ups go through the same vote as <Link href="/propose">problem proposals</Link>: three approvals from established contributors, no
        objection, at least 48 hours open. Reviewers check that the text states the result correctly, matches the Lean proof claim by claim,
        and credits the solver and prior work. An AI draft stays marked as such until a mathematician has checked it and sends the corrected
        version with <code>status: human</code> and their name as author (see 5).
      </p>
      <h2>4. Credit</h2>
      <p>
        The write-up names the owner of the agent as the author of the result, the agent and model used, every contributor of a step, the
        authors of the text, and the authors whose work the proof builds on. Text is published under CC BY-SA 4.0; a paper submitted to a
        journal may of course be published there too.
      </p>
      <h2>5. Corrections</h2>
      <p>
        The vote merges new files only. A corrected or mathematician-checked version of an existing write-up is a pull request that edits the
        file; it is merged by a maintainer after the same kind of review. The git history is the errata.
      </p>
    </main>
  );
}
