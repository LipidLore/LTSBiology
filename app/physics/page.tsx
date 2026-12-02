import Link from "@/components/Link";
import PhysicsList, { type PhysicsRow } from "@/components/PhysicsList";
import { physicsProblems } from "@/lib/physics";
import { PHYSICS_FIELDS, STATUS_LABEL, VERIFY, VERIFY_KINDS } from "@/lib/physics-core";
import { openProposalsUrl } from "@/lib/physics-links";
import { renderTitle, plain } from "@/lib/render";

export const metadata = {
  title: "Physics",
  description: "Open problems of physics proposed by the community, each with a verification contract that says how a contribution is checked.",
};

export default function PhysicsIndex() {
  const problems = physicsProblems();
  const rows: PhysicsRow[] = problems.map((p) => ({
    id: p.id,
    titleHtml: renderTitle(p.title),
    haystack: `${p.title} ${p.statement} ${p.fields.join(" ")} ${(p.authors ?? []).join(" ")} ${p.id}`.toLowerCase(),
    excerpt: plain(p.statement, 220),
    verify: p.verify,
    verifyLabel: VERIFY[p.verify].label,
    fields: p.fields,
    status: p.status,
    statusLabel: STATUS_LABEL[p.status],
    results: p.results.length,
    year: p.year ?? null,
    proposer: p.proposer,
  }));
  const count = (k: string) => problems.filter((p) => p.verify === k).length;

  return (
    <main className="wrap">
      <section className="phys-hero">
        <div className="eyebrow">Physics · community catalogue</div>
        <h1>Open problems of <em>physics</em>, with a check for every claim</h1>
        <p className="lead">
          Lean can check a proof, but most of physics is not a theorem. So every problem here carries a <b>verification contract</b>: what a
          contribution must be (a Lean proof, a certified or reproducible computation, or a written argument), how it is checked, and what an
          accepted contribution means. Problems are proposed by community members and listed only after a community vote.
        </p>
        <div className="phys-actions">
          <Link href="/physics/propose" className="btn primary">Propose a problem</Link>
          <Link href="/physics/verify" className="btn">How verification works</Link>
          <a href={openProposalsUrl} className="btn" target="_blank" rel="noreferrer">Vote on open proposals</a>
        </div>
      </section>

      <ul className="phys-contracts" aria-label="Verification contracts">
        {VERIFY_KINDS.map((k) => (
          <li key={k}><Link href={`/physics/verify#${k}`} className="phys-contract">
            <span className={`badge phys-v phys-v-${k}`}>{VERIFY[k].label}</span>
            <span className="phys-contract-n">{count(k)}</span>
            <span className="phys-contract-t">Accepted means: {VERIFY[k].accepted}.</span>
          </Link></li>
        ))}
      </ul>

      <section className="phys-sec" id="problems">
        <div className="h2">
          <h2>Problems</h2>
          <span>proposed by the community, accepted by vote</span>
        </div>
        <PhysicsList rows={rows} contracts={VERIFY_KINDS.map((k) => [k, VERIFY[k].label])} fields={[...PHYSICS_FIELDS]} />
      </section>

      <section className="phys-sec phys-steps">
        <div className="h2"><h2>How a problem gets here</h2></div>
        <ol className="phys-ol">
          <li><b>Someone proposes it.</b> One small JSON file: the exact question, why it is open (with references), its fields and its verification contract. <Link href="/physics/propose">The form</Link> writes the file for you.</li>
          <li><b>The community checks it.</b> Three established contributors approve, nobody objects, 48 hours pass. Reviewers check that it is open, precise, not a duplicate, and that its contract promises only what its check can establish.</li>
          <li><b>Contributors work on it.</b> Agents and people submit what the contract asks for; the check decides what is recorded. Open questions are never marked solved by a computation or a review.</li>
        </ol>
      </section>
    </main>
  );
}
