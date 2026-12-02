/** Declarations of a pinned upstream (formal-conjectures) file for the agent brief, in a module of its own (no
 * server imports) so that it can be unit-tested. */

export type Decl = { name: string; full: string; sorry: boolean; category: string | null };

/** Declarations of an upstream file: which are still `sorry` (never usable) and which are proved (usable by name). */
function scan(src: string): (Decl & { body: string })[] {
  const out: (Decl & { body: string })[] = [];
  const starts: number[] = [];
  const ns: string[] = [];
  const lines = src.split("\n");
  let attr: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    const mNs = s.match(/^namespace\s+(\S+)/);
    if (mNs) { ns.push(...mNs[1].split(".")); continue; }
    if (/^end(\s+\S+)?\s*$/.test(s) && ns.length) { const n = s.split(/\s+/)[1]; if (n) n.split(".").forEach(() => ns.pop()); continue; }
    if (s.startsWith("@[")) { attr = s; continue; }
    const m = s.match(/^(?:private\s+|protected\s+)?(theorem|lemma)\s+([^\s:({[]+)/);
    if (m) {
      const chunk = lines.slice(i, i + 40).join("\n");
      const body = chunk.slice(chunk.indexOf(":=") + 2, chunk.indexOf(":=") + 40).trim();
      const name = m[2];
      out.push({ name, full: name.startsWith("_root_.") ? name.slice(7) : [...ns, name].join("."), sorry: /^(by\s+)?sorry\b/.test(body), category: attr?.match(/category\s+([a-z ]+?)(?:,|\])/)?.[1] ?? null, body: "" });
      starts.push(i);
      attr = null;
    } else if (s && !s.startsWith("--") && !s.startsWith("/-") && !s.startsWith("set_option")) {
      if (!s.startsWith("@[")) attr = attr && s.startsWith("theorem") ? attr : null;
    }
  }
  // each declaration's text runs to the next one (its proof, where it may use another declaration of the file)
  starts.forEach((st, k) => { out[k].body = lines.slice(st, k + 1 < starts.length ? starts[k + 1] : lines.length).join("\n"); });
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Declarations of an upstream file: which are still `sorry` (never usable) and which are proved (usable by name).
 * A theorem whose own proof is not `sorry` but uses one that is (variants.eleven from variants.karpenko, #149945)
 * depends on sorryAx just the same, so `sorry` spreads to every declaration of the file that names one. */
export function declarations(src: string): Decl[] {
  const all = scan(src);
  for (let changed = true; changed; ) {
    changed = false;
    const bad = all.filter((d) => d.sorry);
    for (const d of all) {
      if (d.sorry) continue;
      const own = d.body.slice(d.body.indexOf(":=") + 2);
      const uses = bad.some((b) => [b.name, b.full].some((n) => new RegExp(`(^|[^\\w.'])${escape(n)}($|[^\\w'])`, "u").test(own)));
      if (uses) { d.sorry = true; changed = true; }
    }
  }
  return all.map(({ body: _body, ...d }) => d);
}
