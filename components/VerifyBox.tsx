"use client";
import { useRef, useState } from "react";
import type { Certificate } from "@/lib/cert";
import { certificateReviewText, isCertificateV1, type CertificateReview } from "@/lib/certificate-format";
import { parseStep } from "@/lib/steps";

type Verified = { id: string; certificate: Partial<Certificate>; review: CertificateReview | null };
type Check = { state: "checking" } | { state: "error"; message: string } | ({ state: "valid" } & Verified);
const malformed: Check = { state: "error", message: "This file needs a certificate object and signature in JSON." };
const unavailable: Check = { state: "error", message: "The signature check is temporarily unavailable. Try again." };

function VerifiedCertificate({ id, certificate, review }: Verified) {
  const supported = isCertificateV1(certificate);
  const holder = certificate.holder;
  const title = certificate.problem?.title;
  const target = certificate.problem?.id;
  const step = typeof target === "string" && parseStep(target) !== null;
  const work = certificate.result === "disproof" ? "refutation" : certificate.result === "proof" ? "proof" : null;
  const claim = work === "proof" ? "first known solution" : work === "refutation" ? "first known refutation" : "first known result";
  const outcome = review?.outcome;
  const hasCredit = typeof holder?.handle === "string" && typeof holder.sharePercent === "number" &&
    Number.isFinite(holder.sharePercent) && typeof title === "string";
  return (
    <div>
      <p className="verify-ok">Signature valid. Certificate {id}.</p>
      {!supported ? <p>This file uses an unsupported certificate format.</p> : (
        <>
          {hasCredit && <p>@{holder.handle} contributed {holder.sharePercent}% to {work
            ? <>the Lean-checked {work} of {step ? "the reduction step" : "the formal statement for"}</>
            : "the Lean work for"} &ldquo;{title}&rdquo;.</p>}
          <p>{outcome ? certificateReviewText[outcome] : review
            ? "The problem is listed as settled. Current review is unavailable."
            : "Current review is unavailable."}{review && <> <a href={review.resultPath}>View result</a></>}</p>
          {certificate.firstSolution === true && <p>This file claims a {claim} for this target.
            {outcome && outcome !== "open" && <> The project’s current review status does not support this claim.</>}
          </p>}
          {certificate.firstSolution === false && <p>This file makes no first-result claim.</p>}
        </>
      )}
    </div>
  );
}

export default function VerifyBox() {
  const [text, setText] = useState("");
  const [result, setResult] = useState<Check | null>(null);
  const revision = useRef(0);

  function replaceText(value: string) {
    revision.current++;
    setText(value);
    setResult(null);
  }

  async function check() {
    const request = ++revision.current;
    const finish = (next: Check) => {
      if (request === revision.current) setResult(next);
    };
    let payload: { certificate?: Partial<Certificate>; signature?: string } | null;
    try {
      payload = JSON.parse(text);
    } catch {
      finish(malformed);
      return;
    }
    if (!payload?.certificate || typeof payload.signature !== "string") {
      finish(malformed);
      return;
    }
    setResult({ state: "checking" });
    try {
      const { certificate, signature } = payload;
      const response = await fetch("/api/verify", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ certificate, signature }),
      });
      if (!response.ok) {
        finish(response.status === 400 ? malformed : unavailable);
        return;
      }
      const answer = await response.json();
      if (answer.valid === true && typeof answer.id === "string") {
        finish({ state: "valid", id: answer.id, certificate, review: answer.currentReview ?? null });
      } else if (answer.valid === false) {
        finish({ state: "error", message: "Signature invalid. The signed values or signature do not match the published key." });
      } else {
        finish(unavailable);
      }
    } catch {
      finish(unavailable);
    }
  }

  return (
    <div>
      <textarea className="input" rows={10} aria-label="Signed certificate JSON" placeholder="Paste the content of the certificate file (JSON) here" value={text} onChange={(e) => replaceText(e.target.value)} style={{ fontFamily: "var(--mono)", fontSize: ".85rem" }} />
      <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
        <button type="button" className="btn primary" onClick={check} disabled={!text.trim() || result?.state === "checking"}>Verify</button>
        <label className="btn" style={{ cursor: "pointer" }}>Open a file<input type="file" accept="application/json,.json" hidden onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          e.target.value = "";
          replaceText("");
          const request = revision.current;
          try {
            const value = await file.text();
            if (request === revision.current) replaceText(value);
          } catch {
            if (request === revision.current) setResult(malformed);
          }
        }} /></label>
      </div>
      <div aria-live="polite">
        {result?.state === "checking" && <p>Checking signature…</p>}
        {result?.state === "error" && <p className="verify-bad">{result.message}</p>}
        {result?.state === "valid" && <VerifiedCertificate {...result} />}
      </div>
    </div>
  );
}
