"use client";
import { useEffect, useMemo, useState } from "react";
import { checkProposal, PHYSICS_FIELDS, VERIFY, VERIFY_KINDS, LIMITS, MAX_BYTES, PROPOSAL_PR_PREFIX, type Verify } from "@/lib/physics-core";
import { newProposalUrl, PHYSICS_DIR } from "@/lib/physics-links";

/**
 * Writes a physics proposal file (content/physics/problems/<id>.json) from a form, checks it with the same rules as the
 * vote (lib/physics-core.ts = tools/physics_check.py), and opens GitHub's "new file" page with it filled in.
 * Nothing is sent anywhere by this page: the draft stays in this browser (localStorage) until you open GitHub.
 */
type Draft = {
  title: string; id: string; idTouched: boolean; statement: string; why_open: string; references: string; fields: string[];
  verify: Verify | ""; verify_note: string; quantity: string; authors: string; year: string; proposer: string;
};

const EMPTY: Draft = {
  title: "", id: "", idTouched: false, statement: "", why_open: "", references: "", fields: [], verify: "", verify_note: "",
  quantity: "", authors: "", year: "", proposer: "",
};
const KEY = "physics-proposal-draft";

/** A saved draft, keeping only values of the right type (an older or hand-edited draft must not break the form). */
function restore(x: unknown): Draft {
  const d: Draft = { ...EMPTY, fields: [] };
  if (!x || typeof x !== "object") return d;
  const o = x as Record<string, unknown>;
  for (const k of Object.keys(EMPTY) as (keyof Draft)[]) {
    const v = o[k];
    if (k === "fields") d.fields = Array.isArray(v) ? v.filter((f): f is string => (PHYSICS_FIELDS as readonly unknown[]).includes(f)).slice(0, 3) : [];
    else if (k === "idTouched") d.idTouched = v === true;
    else if (k === "verify") d.verify = typeof v === "string" && (VERIFY_KINDS as string[]).includes(v) ? (v as Verify) : "";
    else if (typeof v === "string") (d as Record<string, unknown>)[k] = v;
  }
  return d;
}

const slug = (t: string) =>
  t.normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase().replace(/\$[^$]*\$/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");

/** The proposal object in the key order of the documentation; optional keys only when filled in. */
function toProposal(d: Draft): Record<string, unknown> {
  const o: Record<string, unknown> = {
    id: d.id,
    title: d.title.trim(),
    statement: d.statement.trim(),
    why_open: d.why_open.trim(),
    references: d.references.split(/\s+/).map((s) => s.trim()).filter(Boolean),
    fields: d.fields,
    verify: d.verify,
    verify_note: d.verify_note.trim(),
  };
  if ((d.verify === "certified" || d.verify === "reproducible") && d.quantity.trim()) o.quantity = d.quantity.trim();
  const authors = d.authors.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
  if (authors.length) o.authors = authors;
  if (d.year.trim()) o.year = /^\d+$/.test(d.year.trim()) ? Number(d.year.trim()) : d.year.trim();
  o.proposer = d.proposer.trim().replace(/^@/, "");
  return o;
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A preview of markdown-lite text with TeX math, like the problem page shows it (KaTeX loaded on first use). */
function Preview({ text }: { text: string }) {
  const [html, setHtml] = useState<string>("");
  useEffect(() => {
    let alive = true;
    import("katex").then(({ default: katex }) => {
      if (!alive) return;
      const tex = (src: string, display: boolean) => katex.renderToString(src, { displayMode: display, throwOnError: false, strict: "ignore", trust: false });
      const out = text.trim().split(/\n{2,}/).map((para) => {
        const parts: string[] = [];
        const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
        let last = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(para))) {
          parts.push(esc(para.slice(last, m.index)).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>"));
          parts.push(m[1] !== undefined ? tex(m[1], true) : tex(m[2]!, false));
          last = m.index + m[0].length;
        }
        parts.push(esc(para.slice(last)).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>"));
        return `<p>${parts.join("")}</p>`;
      }).join("");
      setHtml(out);
    }).catch(() => setHtml(`<p>${esc(text)}</p>`));
    return () => { alive = false; };
  }, [text]);
  return <div className="statement pb-preview" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Counter({ value, k }: { value: string; k: keyof typeof LIMITS }) {
  const n = Array.from(value.trim()).length;
  const [lo, hi] = LIMITS[k];
  return <span className={`pb-count${n && (n < lo || n > hi) ? " bad" : ""}`}>{n} / {lo}–{hi}</span>;
}

/** knownIds / knownTitles: the catalogue at build time (ids and normalized titles), so the form refuses a duplicate as the vote does. */
export default function ProposalBuilder({ knownIds = [], knownTitles = [] }: { knownIds?: string[]; knownTitles?: string[] }) {
  const [d, setD] = useState<Draft>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [preview, setPreview] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) setD(restore(JSON.parse(raw)));
    } catch { /* private window or blocked storage: start empty */ }
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (!loaded) return;
    try { localStorage.setItem(KEY, JSON.stringify(d)); } catch { /* not saved: fine */ }
  }, [d, loaded]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => {
    const n = { ...x, [k]: v };
    if (k === "title" && !x.idTouched) n.id = slug(String(v));
    return n;
  });
  const obj = useMemo(() => toProposal(d), [d]);
  const json = useMemo(() => JSON.stringify(obj, null, 2) + "\n", [obj]);
  const known = useMemo(() => ({ ids: new Set(knownIds), titles: new Set(knownTitles) }), [knownIds, knownTitles]);
  const errors = useMemo(() => {
    const errs = checkProposal(obj, `${d.id}.json`, null, known);
    // the vote also refuses a file over MAX_BYTES of UTF-8 (tools/proposal_vote.py), which non-Latin text can reach
    const bytes = new TextEncoder().encode(json).length;
    if (bytes > MAX_BYTES) errs.push(`the file is ${bytes} bytes, more than ${MAX_BYTES / 1000} KB: shorten the texts`);
    return errs;
  }, [obj, d.id, known, json]);
  const ghUrl = errors.length ? null : newProposalUrl(d.id, json);
  const tooLong = !errors.length && !newProposalUrl(d.id, json);

  const copy = async () => {
    try { await navigator.clipboard.writeText(json); setCopied(true); setTimeout(() => setCopied(false), 1800); } catch { setCopied(false); }
  };
  const toggleField = (f: string) => set("fields", d.fields.includes(f) ? d.fields.filter((x) => x !== f) : d.fields.length >= 3 ? d.fields : [...d.fields, f]);
  const needsQuantity = d.verify === "certified" || d.verify === "reproducible";

  return (
    <form className="pb" onSubmit={(e) => e.preventDefault()} aria-describedby="pb-help">
      <p id="pb-help" className="pb-help">Everything stays in this browser until you press &quot;Open on GitHub&quot;. Math: <code>$…$</code> inline, <code>$$…$$</code> displayed.</p>

      <label className="pb-l">Title <Counter value={d.title} k="title" />
        <input className="input" value={d.title} onChange={(e) => set("title", e.target.value)} placeholder="Short and precise; no claims of difficulty" />
      </label>
      <label className="pb-l">File name (id)
        <span className="pb-id"><span>{PHYSICS_DIR}/</span>
          <input className="input" value={d.id} onChange={(e) => setD((x) => ({ ...x, id: e.target.value, idTouched: true }))} placeholder="lowercase-words-with-hyphens" spellCheck={false} />
          <span>.json</span></span>
      </label>
      <label className="pb-l">The problem <Counter value={d.statement} k="statement" />
        <textarea className="input" rows={8} value={d.statement} onChange={(e) => set("statement", e.target.value)}
          placeholder="The exact question. Define the system or model, every quantity, every limit taken, and what would count as an answer." />
      </label>
      {d.statement.trim() && (
        <div className="pb-prev">
          <button type="button" className="linkbtn" onClick={() => setPreview((x) => !x)} aria-expanded={preview}>{preview ? "Hide the preview" : "Preview the math"}</button>
          {preview && <Preview text={d.statement} />}
        </div>
      )}
      <label className="pb-l">Why it is open <Counter value={d.why_open} k="why_open" />
        <textarea className="input" rows={4} value={d.why_open} onChange={(e) => set("why_open", e.target.value)}
          placeholder="Who stated it as open, where and when; the best known partial results; the most recent source you know." />
      </label>
      <label className="pb-l">References (https links, one per line, up to 10)
        <textarea className="input" rows={3} value={d.references} onChange={(e) => set("references", e.target.value)} placeholder="https://arxiv.org/abs/…" spellCheck={false} />
      </label>

      <fieldset className="pb-f">
        <legend>Fields (1 to 3)</legend>
        <div className="pb-chips">
          {PHYSICS_FIELDS.map((f) => (
            <button key={f} type="button" className="tab" aria-pressed={d.fields.includes(f)} onClick={() => toggleField(f)}
              disabled={!d.fields.includes(f) && d.fields.length >= 3}>{f}</button>
          ))}
        </div>
      </fieldset>

      <fieldset className="pb-f">
        <legend>Verification contract: how could a contribution be checked?</legend>
        <div className="pb-verify">
          {VERIFY_KINDS.map((k) => (
            <label key={k} className={`pb-radio${d.verify === k ? " on" : ""}`}>
              <input type="radio" name="verify" value={k} checked={d.verify === k} onChange={() => set("verify", k)} />
              <b>{VERIFY[k].label}</b>
              <span>{VERIFY[k].deliverable}</span>
              <span className="pb-acc">Accepted means: {VERIFY[k].accepted}.</span>
            </label>
          ))}
        </div>
        <p className="pb-help">Choose the weakest contract that fits: reviewers object to a contract that promises more than its check can establish.
          A question that only new experiments could answer is not listed here.</p>
      </fieldset>

      <label className="pb-l">Why this contract fits <Counter value={d.verify_note} k="verify_note" />
        <textarea className="input" rows={2} value={d.verify_note} onChange={(e) => set("verify_note", e.target.value)}
          placeholder="One or two sentences: what a contributor would submit, and what the check would establish." />
      </label>
      {needsQuantity && (
        <label className="pb-l">Quantity to compute <Counter value={d.quantity} k="quantity" />
          <textarea className="input" rows={3} value={d.quantity} onChange={(e) => set("quantity", e.target.value)}
            placeholder="The exact quantity: its definition, conventions, units, and the parameters at which it is wanted." />
        </label>
      )}
      <div className="pb-row">
        <label className="pb-l">Posed by (optional; separate names with ;)
          <input className="input" value={d.authors} onChange={(e) => set("authors", e.target.value)} />
        </label>
        <label className="pb-l">Year posed (optional)
          <input className="input" inputMode="numeric" value={d.year} onChange={(e) => set("year", e.target.value)} />
        </label>
        <label className="pb-l">Your GitHub login (the account that opens the pull request)
          <input className="input" value={d.proposer} onChange={(e) => set("proposer", e.target.value)} spellCheck={false} autoComplete="username" />
        </label>
      </div>

      <div className="pb-out">
        <div className="pb-status" aria-live="polite">
          {errors.length === 0 ? <span className="pb-ok">The file passes the format check.</span> : (
            <>
              <span>{errors.length} thing{errors.length === 1 ? "" : "s"} to fix before the vote.</span>{" "}
              <button type="button" className="linkbtn" onClick={() => setShowErrors((s) => !s)} aria-expanded={showErrors} aria-controls="pb-errs">{showErrors ? "Hide" : "Show"}</button>
              {showErrors && <ul className="pb-errs" id="pb-errs">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
            </>
          )}
        </div>
        <pre className="pb-json" aria-label="The proposal file">{json}</pre>
        <div className="pb-actions">
          {ghUrl ? <a className="btn primary" href={ghUrl} target="_blank" rel="noreferrer">Open on GitHub</a>
            : <button type="button" className="btn primary" disabled title={tooLong ? "Too long for a link: copy the file instead" : "Fix the format first"}>Open on GitHub</button>}
          <button type="button" className="btn" onClick={copy}>{copied ? "Copied" : "Copy the file"}</button>
          <button type="button" className="btn" onClick={() => { if (confirm("Clear the form?")) setD(EMPTY); }}>Clear</button>
        </div>
        <p className="pb-help">
          {tooLong ? "This proposal is too long to pass in a link: copy the file and create it on GitHub yourself. " : ""}
          On GitHub, commit the file to a new branch (GitHub forks the repository for you if needed) and open a pull request titled{" "}
          <code>{PROPOSAL_PR_PREFIX}{d.title.trim() || "<title>"}</code>.
        </p>
      </div>
    </form>
  );
}
