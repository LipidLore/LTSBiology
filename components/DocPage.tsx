import Link from "@/components/Link";
import { notFound } from "next/navigation";
import { readDoc, renderMarkdown } from "@/lib/md";
import { REPO_URL } from "@/lib/site";

export default function DocPage({ section, slug, back }: { section: string; slug: string; back: [string, string] }) {
  const d = readDoc(section, slug);
  if (!d) notFound();
  const problem = d.meta.problem;
  return (
    <main className="wrap prose">
      <div className="crumbs"><Link href={back[0]}>{back[1]}</Link></div>
      <h1>{d.title}</h1>
      <p style={{ color: "var(--faint)" }}>{d.date}{d.author ? ` · ${d.author}` : ""}</p>
      {section === "papers" && d.meta.status === "ai-draft" ? (
        <p className="callout">
          <b>AI draft, not yet checked by a mathematician.</b> It was prepared by an AI agent from the Lean proof and accepted by a community
          vote; the Lean proof is the reference. Mathematicians are welcome to check, correct and rewrite it:{" "}
          <a href={`${REPO_URL}/issues/new?template=writeup-volunteer.yml&title=${encodeURIComponent(`Volunteer: ${problem ?? slug}`)}&problem=${encodeURIComponent(problem ?? "")}`} target="_blank" rel="noreferrer">volunteer</a>.
        </p>
      ) : null}
      {section === "papers" && problem ? (
        <p style={{ fontSize: ".9rem" }}>
          Result: <Link href={`/p/${encodeURIComponent(problem)}`}>{problem}</Link> · Lean proof:{" "}
          <a href={`${REPO_URL}/blob/main/proofs/${encodeURIComponent(problem)}.lean`} target="_blank" rel="noreferrer">proofs/{problem}.lean</a>
        </p>
      ) : null}
      <div dangerouslySetInnerHTML={{ __html: renderMarkdown(d.body) }} />
    </main>
  );
}
