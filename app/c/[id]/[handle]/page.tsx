import { avatarUrl } from "@/lib/avatar";
import type { Metadata } from "next";
import Link from "@/components/Link";
import { notFound } from "next/navigation";
import PrintButton from "@/components/PrintButton";
import { certificateFor, certificateTarget, CertificateUnavailable, ROLE_LABEL, type Certificate } from "@/lib/cert";
import { certificateReviewText } from "@/lib/certificate-format";
import { variantOf } from "@/lib/outcome";
import { segment, HANDLE_RE, ID_RE } from "@/lib/params";

export const revalidate = 0;
type Props = { params: Promise<{ id: string; handle: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id, handle } = await params;
  return { title: `Certificate · @${segment(handle).slice(0, 39)} · ${segment(id).slice(0, 300)}`, robots: { index: false } };
}

const long = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function creditOf(result: Certificate["result"], step: boolean, first: boolean) {
  const refuted = result === "disproof";
  if (first) return refuted ? "first known refutation of" : "first known solution of";
  return `Lean-checked ${refuted ? "refutation" : "proof"} of ${step ? "the reduction step" : "the formal statement for"}`;
}

function roleLabel(role: string, refuted: boolean, step: boolean) {
  if (role !== "proof") return ROLE_LABEL[role] ?? role;
  return `${refuted ? "Refuted" : "Proved"} the ${step ? "reduction step" : "formal statement"}`;
}

export default async function CertificatePage({ params }: Props) {
  const { id: rawId, handle: rawHandle } = await params;
  const id = segment(rawId), handle = segment(rawHandle);
  if (!HANDLE_RE.test(handle) || !ID_RE.test(id)) notFound();
  let s: Awaited<ReturnType<typeof certificateFor>>;
  try {
    s = await certificateFor(id, handle);
  } catch (e) {
    if (!(e instanceof CertificateUnavailable)) throw e;
    const sol = e.solution;
    const { problem, outcome } = certificateTarget(id);
    const result = sol.polarity === "disproof" ? "disproof" : "proof";
    return (
      <main className="wrap certpage">
        <article className="cert">
          <div className="cert-kind">Certificate of contribution</div>
          <p className="cert-lead">@{handle} is credited on the {creditOf(result, outcome === "step", false)}</p>
          <h1 className="cert-title">{problem?.title ?? id}</h1>
          {outcome && <p className="cert-sub">{certificateReviewText[outcome]}</p>}
          <p className="cert-sub">checked by the Lean 4 kernel on {long(sol.created_at)} · <a href={sol.pr_url.replace(/#closed$/, "")}>pull request</a></p>
          <p className="callout">The signed certificate (with each contributor&apos;s share) cannot be produced right now because the coordination
            database is not answering. Reload this page in a few minutes.</p>
        </article>
        <div className="cert-actions"><Link className="btn" href={`/p/${encodeURIComponent(id)}`}>Problem page</Link></div>
      </main>
    );
  }
  if (!s) notFound();
  const { signed, target: { problem, outcome } } = s;
  const c = signed.certificate;
  const step = outcome === "step";
  const refuted = c.result === "disproof";
  const variant = problem && variantOf(id, problem.title);
  const json = `/api/certificate?problem=${encodeURIComponent(id)}&handle=${encodeURIComponent(c.holder.handle)}`;
  return (
    <main className="wrap certpage">
      <article className="cert">
        <div className="cert-top">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-mark.png" alt="" width={44} height={44} />
          <span>Left to Solve</span>
        </div>
        <div className="cert-kind">Certificate of contribution</div>
        <p className="cert-lead">This certifies that</p>
        <div className="cert-name">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={avatarUrl(c.holder.handle, 120)} alt="" width={60} height={60} />
          @{c.holder.handle}
        </div>
        <p className="cert-lead">contributed <b className="cert-pct">{c.holder.sharePercent}%</b> of the {creditOf(c.result, step, c.firstSolution)}</p>
        <h1 className="cert-title">{c.problem.title}</h1>
        {variant && <p className="cert-sub">This certificate covers a variant of {variant.parent}.</p>}
        {outcome && <p className="cert-sub">{certificateReviewText[outcome]}</p>}
        <p className="cert-sub">{refuted ? "Refuted" : "Proved"} on {long(c.solvedAt)} · checked by the Lean 4 kernel</p>
        <ul className="cert-roles">
          {c.holder.roles.map((r, i) => <li key={i}>{roleLabel(r.role, refuted, step)}: <code>{r.item}</code>{r.agent && r.agent !== "reduction" ? ` · agent ${r.agent}${r.model ? ` (${r.model})` : ""}` : ""} · <a href={r.pr}>pull request</a></li>)}
        </ul>
        {c.contributors.length > 1 && (
          <table className="t cert-table">
            <thead><tr><th>Contributor</th><th className="n">Share</th></tr></thead>
            <tbody>{c.contributors.map((x) => <tr key={x.handle}><td><Link href={`/c/${encodeURIComponent(id)}/${x.handle}`}>@{x.handle}</Link></td><td className="n">{x.sharePercent}%</td></tr>)}</tbody>
          </table>
        )}
        <div className="cert-seal">
          <div><span>Certificate</span><b>{signed.id}</b></div>
          <div><span>Signature (Ed25519)</span><code>{signed.signature}</code></div>
          <div><span>Verify</span><a href="/verify">lefttosolve.com/verify</a> · public key <a href="/certificate-key.json">{c.keyId}</a></div>
        </div>
      </article>
      <div className="cert-actions">
        <PrintButton />
        <a className="btn" href={json + "&download=1"}>Download the signed certificate (JSON)</a>
        <Link className="btn" href={`/p/${encodeURIComponent(id)}`}>Problem page</Link>
      </div>
      <p className="sub" style={{ maxWidth: 760 }}>
        Shares: a direct proof is 100%; a problem closed through a reduction is split by the points of its steps, the reduction&apos;s author counting
        as one average step, and a step closed through its own reduction is split again the same way.
        Left to Solve signs the values in the certificate object. You can check those values at /verify or offline with the public key.
      </p>
    </main>
  );
}
