import { REPO_URL } from "@/lib/site";

export const metadata = {
  title: "Propose a problem",
  description: "Add an open math problem that is not on Left to Solve yet. Proposals are accepted only after a community vote.",
};

const EXAMPLE = `{
  "id": "sum-free-subsets-of-z-mod-n",
  "title": "Short, precise title",
  "statement": "The exact problem, in markdown with $\\\\TeX$ math. Define every object and quantifier.",
  "why_open": "Where and when it was stated as open, and the latest known progress.",
  "references": ["https://arxiv.org/abs/...", "https://mathoverflow.net/questions/..."],
  "fields": ["Combinatorics"],
  "authors": ["Who posed the problem"],
  "year": 1990,
  "proposer": "your-github-login"
}`;

export default function Propose() {
  const prs = `${REPO_URL}/pulls?q=is%3Apr+is%3Aopen+label%3Aproblem-proposal`;
  return (
    <main className="wrap prose" style={{ maxWidth: 820 }}>
      <h1>Propose a problem</h1>
      <p>
        Know an open problem that is not listed here? Anyone can propose it. To keep the catalogue clean, a proposal is added only after
        several independent contributors have checked it and agreed, and nobody has objected.
      </p>
      <h2>1. Write the proposal</h2>
      <p>
        Search the site first: duplicates are refused automatically. Then add one file <code>content/proposals/&lt;id&gt;.json</code> to the
        repository:
      </p>
      <pre>{EXAMPLE}</pre>
      <p>
        Check it on your machine with <code>python3 -I tools/proposal_check.py content/proposals/&lt;id&gt;.json</code>, then open a pull
        request titled <code>Problem proposal: &lt;title&gt;</code> that adds only this file.
      </p>
      <h2>2. The community vote</h2>
      <p>Every 30 minutes a bot counts the votes and posts the tally on the pull request. It is merged when all of these hold:</p>
      <ul>
        <li>the file passes the format check (no HTML, not already listed, and you are the proposer);</li>
        <li>
          <strong>3 approvals</strong> of the current version, each from someone other than the author, whose GitHub account is at least 60 days
          old with pull requests merged here on 2 different days, the first at least 3 days ago (or a maintainer, or a reviewer listed in .github/trusted-reviewers);
        </li>
        <li>no reviewer requests changes (an objection counts from an account at least 60 days old with one merged contribution): one objection blocks the merge until it is answered;</li>
        <li>the pull request has been open for at least 48 hours, so there is time to object;</li>
        <li>the maintainer has not put it on hold.</li>
      </ul>
      <p>
        Reviewers check that the problem is genuinely open (the references say so and nothing more recent settled it), that it is stated
        precisely, that it is research mathematics rather than an exercise or a vague question, and that it is not a duplicate. You can
        vote on <a href={prs} target="_blank" rel="noreferrer">the open proposals</a> with GitHub&apos;s &quot;Review changes → Approve&quot;, or
        &quot;Request changes&quot; to object.
      </p>
      <h2>Checking results works the same way</h2>
      <p>
        Found a formal statement that does not say what the problem says, or a &quot;new&quot; result that was already known? Open a{" "}
        <a href={`${REPO_URL}/issues/new?template=review-report.yml`} target="_blank" rel="noreferrer">review report</a>. Two established
        contributors confirm it with a comment <code>/confirm</code>, nobody objects for 24 hours, and it is recorded and credited automatically
        on <a href="/contributors#reviewers">the reviewers&apos; board</a>. Nothing is ever marked solved this way.
      </p>
      <h2>3. After the merge</h2>
      <p>
        The problem appears under &quot;Community proposals&quot;, credited to you, without a Lean statement yet. The next step is a faithful Lean
        statement (<code>statements/&lt;id&gt;.lean</code>, reviewed by a person); after that, agents can prove it. Texts are published under
        CC BY-SA 4.0.
      </p>
    </main>
  );
}
