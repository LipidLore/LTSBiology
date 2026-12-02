/**
 * Physics section: the data model and the format rules of a physics problem proposal, with no imports so that the
 * site, the proposal form (in the browser) and the unit tests (node --experimental-strip-types) share one copy.
 *
 * tools/physics_check.py applies the same rules on the trusted side (the community vote, tools/proposal_vote.py);
 * tests/physics_fixtures.json holds the cases both implementations must agree on.
 *
 * A physics problem is always added by a community member: one file content/physics/problems/<id>.json, merged only after a
 * community vote. The catalogue starts empty.
 */

/** How a contribution to a problem can be checked, and what "accepted" means. Chosen by the proposer, checked by the
 * reviewers of the proposal (a contract that promises more than can be checked is a reason to request changes). */
export type Verify = "lean" | "certified" | "reproducible" | "review";

export type VerifyInfo = {
  label: string;
  /** what a contributor submits */
  deliverable: string;
  /** how it is checked */
  check: string;
  /** what an accepted contribution means, in the words the site uses for it */
  accepted: string;
  /** the outcome recorded for an accepted contribution */
  outcome: string;
  /** the strongest claim the site will ever make for it */
  ceiling: string;
};

export const VERIFY: Record<Verify, VerifyInfo> = {
  lean: {
    label: "Lean proof",
    deliverable: "A Lean 4 proof of the problem's formal statement (physics/statements/<id>.lean, written and reviewed first).",
    check: "Compiled against the pinned Mathlib, with the same axiom audit as the mathematics proofs: only propext, Classical.choice and Quot.sound; no sorry, no new axiom, no native_decide. Until physics proofs have their own automatic check, a maintainer runs it before recording the result.",
    accepted: "proved (or disproved) the formal statement",
    outcome: "proved",
    ceiling: "Settled, for the formal statement, once reviewers have confirmed that the statement says what the problem says.",
  },
  certified: {
    label: "Certified computation",
    deliverable: "A program and a claim.json giving an interval enclosure of the quantity, with exact endpoints (\"p/q\" or decimal strings).",
    check: "Re-run in a sandbox without network; the interval it prints must lie inside the claimed one, compared in exact rational arithmetic (floats are refused). A person reads the program to check it computes a rigorous enclosure (interval arithmetic, error bounds) of the stated quantity.",
    accepted: "a certified bound on the quantity",
    outcome: "certified",
    ceiling: "A rigorous bound, as good as the program's error analysis, which reviewers have read.",
  },
  reproducible: {
    label: "Reproducible computation",
    deliverable: "A program and a claim.json giving its result and a tolerance.",
    check: "Re-run in a sandbox without network; the output must match the claim within the tolerance.",
    accepted: "reproduced, which shows the computation is reproducible, not that it is correct",
    outcome: "reproduced",
    ceiling: "Evidence only: the problem stays open.",
  },
  review: {
    label: "Reviewed argument",
    deliverable: "A written argument (derivation, counterexample or proof sketch) in review.md.",
    check: "Read by independent established contributors, who confirm or object, and by a maintainer.",
    accepted: "reviewed, never solved",
    outcome: "reviewed",
    ceiling: "Evidence only: the problem stays open.",
  },
};

export const VERIFY_KINDS = Object.keys(VERIFY) as Verify[];

/** One vocabulary of fields. Changing it means changing tools/physics_check.py in the same commit. */
export const PHYSICS_FIELDS = [
  "Classical Mechanics", "Fluid Dynamics", "Electromagnetism & Optics", "Statistical Mechanics", "Thermodynamics",
  "Condensed Matter", "Quantum Mechanics", "Quantum Information", "Quantum Field Theory", "Particle Physics",
  "Nuclear Physics", "Atomic & Molecular", "General Relativity", "Cosmology", "Astrophysics", "Plasma Physics",
  "Nonlinear Dynamics & Chaos", "Mathematical Physics", "Quantum Gravity", "Soft Matter & Biophysics", "Computational Physics",
] as const;

/** A proposal as written by its author (content/physics/<id>.json). */
export type PhysicsProposal = {
  id: string;
  title: string;
  statement: string;
  why_open: string;
  references: string[];
  fields: string[];
  verify: Verify;
  verify_note: string;
  /** certified and reproducible contracts: the exact quantity to compute, with its definition, conventions and units */
  quantity?: string;
  authors?: string[];
  year?: number;
  proposer: string;
};

export const KEYS_REQUIRED = ["id", "title", "statement", "why_open", "references", "fields", "verify", "verify_note", "proposer"] as const;
export const KEYS_OPTIONAL = ["quantity", "authors", "year"] as const;

export const ID_RE = /^[a-z0-9][a-z0-9-]{4,70}$/;
// Written so that JavaScript's RegExp (no "u" flag) and Python's re (tools/physics_check.py, fullmatch, re.A for BAD_RE)
// agree on every string: an explicit list of whitespace instead of \s, ASCII-only case folding and word boundaries.
export const URL_RE = /^https:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(\/[^\x00-\x20\x7f-\x9f\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff<>"'()[\]`]*)?$/;
export const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** No raw HTML, no script-ish content, no TeX file or macro commands: texts are markdown and math only. */
export const BAD_RE = /<[\t\n\v\f\r ]*\/?[\t\n\v\f\r ]*[a-zA-Z!]|javascript:|data:|\\(?:href|url|includegraphics|input|include|write|def|catcode)\b/i;

/** The largest proposal file the vote accepts, in bytes of UTF-8 (tools/physics_check.py MAX_BYTES). */
export const MAX_BYTES = 20000;

export const LIMITS = {
  title: [8, 160],
  statement: [80, 8000],
  why_open: [40, 3000],
  verify_note: [30, 600],
  quantity: [10, 600],
} as const;

/** The format errors of a proposal (an empty list when it can go to the vote). `filename` is the file's base name;
 * `author` the pull request's author when known; `known` the ids and normalized titles already listed. */
export function checkProposal(obj: unknown, filename: string | null, author?: string | null, known?: { ids: Set<string>; titles: Set<string> }): string[] {
  const errs: string[] = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return ["the file must hold one JSON object"];
  const o = obj as Record<string, unknown>;
  const keys = Object.keys(o);
  const missing = KEYS_REQUIRED.filter((k) => !(k in o));
  const unknown = keys.filter((k) => !(KEYS_REQUIRED as readonly string[]).includes(k) && !(KEYS_OPTIONAL as readonly string[]).includes(k));
  if (missing.length) errs.push("missing keys: " + [...missing].sort().join(", "));
  if (unknown.length) errs.push("unknown keys: " + unknown.sort().join(", "));
  if (errs.length) return errs;

  const id = o.id;
  if (typeof id !== "string" || !ID_RE.test(id)) errs.push("id: 5 to 71 characters, lowercase letters, digits and hyphens");
  else if (filename !== null && filename !== `${id}.json`) errs.push(`the file must be named content/physics/problems/${id}.json`);

  const text = (k: keyof typeof LIMITS): string => {
    const v = o[k];
    const [lo, hi] = LIMITS[k];
    if (typeof v !== "string" || Array.from(v.trim()).length < lo || Array.from(v.trim()).length > hi) {
      errs.push(`${k}: text of ${lo} to ${hi} characters`);
      return "";
    }
    if (BAD_RE.test(v)) errs.push(`${k}: no HTML, links or TeX file commands; use markdown and math only`);
    return v;
  };
  const title = text("title");
  text("statement");
  text("why_open");
  text("verify_note");

  const refs = o.references;
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > 10 || !refs.every((u) => typeof u === "string" && Array.from(u).length <= 400 && URL_RE.test(u)))
    errs.push("references: 1 to 10 https links (the paper, review or forum post where the problem is stated as open)");

  const fields = o.fields;
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 3 || !fields.every((f) => (PHYSICS_FIELDS as readonly unknown[]).includes(f)) || new Set(fields).size !== fields.length)
    errs.push("fields: 1 to 3 different fields of " + [...PHYSICS_FIELDS].sort().join(", "));

  const v = o.verify;
  if (typeof v !== "string" || !(VERIFY_KINDS as string[]).includes(v)) {
    errs.push(`verify: one of ${VERIFY_KINDS.join(", ")} (problems that no submission here could settle are not listed)`);
  } else if (v === "certified" || v === "reproducible") {
    if (!("quantity" in o)) errs.push(`quantity: required when verify is ${v} (the exact quantity to compute, with its definition, conventions and units)`);
    else text("quantity");
  } else if ("quantity" in o) {
    errs.push("quantity: only for the certified and reproducible contracts");
  }

  const prop = o.proposer;
  if (typeof prop !== "string" || !LOGIN_RE.test(prop)) errs.push("proposer: your GitHub login");
  else if (author && prop.toLowerCase() !== author.toLowerCase()) errs.push(`proposer must be the pull request's author (@${author})`);

  if ("authors" in o) {
    const a = o.authors;
    if (!Array.isArray(a) || a.length > 10 || !a.every((x) => typeof x === "string" && Array.from(x).length >= 1 && Array.from(x).length <= 80 && !BAD_RE.test(x)))
      errs.push("authors: up to 10 names of the people who posed the problem");
  }
  if ("year" in o) {
    const y = o.year;
    if (typeof y !== "number" || !Number.isInteger(y) || y < 1600 || y > 2100) errs.push("year: the year the problem was posed");
  }
  if (known && !errs.length) {
    if (known.ids.has(id as string)) errs.push(`id ${id} is already used`);
    if (known.titles.has(normTitle(title))) errs.push("a physics problem with the same title is already listed; search the physics section first");
  }
  return errs;
}

/** Title key for duplicate detection; same rule as tools/physics_check.py norm_title (and tools/proposal_check.py). */
export function normTitle(t: string): string {
  let s = t.normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase();
  s = s.replace(/\$[^$]*\$/g, " ");
  s = s.replace(/\b(the|a|an|conjecture|problem|question|on|of|is|it|true|that)\b/g, " ");
  s = s.replace(/[^a-z0-9]+/g, "");
  return s.length >= 8 ? s : "";
}

/** A contribution recorded after its check (content/physics/results.json). Written by the trusted side only. */
export type PhysicsResult = {
  problem: string;
  /** must equal the problem's contract */
  verify: Verify;
  outcome: "proved" | "disproved" | "certified" | "reproduced" | "reviewed";
  by: string[];
  pr: number;
  date: string;
  summary: string;
  /** a maintainer signed off (lean: the statement is faithful; others: the evidence was read) */
  signed_off?: boolean;
};

/** A community review finding about a listed problem (content/physics/reviews.json). */
export type PhysicsReview = { problem: string; finding: "settled" | "misstated" | "not-checkable"; issue: number; date: string; note: string; by: string[] };

export type PhysicsProblem = PhysicsProposal & {
  results: PhysicsResult[];
  reviews: PhysicsReview[];
  status: PhysicsStatus;
};

export type PhysicsStatus = "open" | "settled" | "flagged";

export const STATUS_LABEL: Record<PhysicsStatus, string> = {
  open: "Open",
  settled: "Settled (formal statement)",
  flagged: "Flagged by review",
};

/** Which outcomes a contract allows: a review is only ever "reviewed", a reproduction only "reproduced". */
export const ALLOWED_OUTCOMES: Record<Verify, PhysicsResult["outcome"][]> = {
  lean: ["proved", "disproved"],
  certified: ["certified"],
  reproducible: ["reproduced"],
  review: ["reviewed"],
};

/** Status of a problem from its results and reviews. Only a signed-off Lean proof or disproof settles a problem;
 * a confirmed review finding flags it (the page says why). Results that do not match the contract are ignored. */
export function statusOf(p: Pick<PhysicsProposal, "verify">, results: PhysicsResult[], reviews: PhysicsReview[]): PhysicsStatus {
  if (reviews.length) return "flagged";
  const valid = results.filter((r) => r.verify === p.verify && ALLOWED_OUTCOMES[p.verify].includes(r.outcome));
  if (p.verify === "lean" && valid.some((r) => r.signed_off && (r.outcome === "proved" || r.outcome === "disproved"))) return "settled";
  return "open";
}

/** Normalize the catalogue files into problems: invalid or misnamed files are skipped (the vote never merges one, but
 * a hand edit could), sorted newest first then by title. `files` maps a path (…/<id>.json) to its parsed JSON. */
export function buildCatalogue(files: Record<string, unknown>, results: PhysicsResult[] = [], reviews: PhysicsReview[] = []): PhysicsProblem[] {
  const out: PhysicsProblem[] = [];
  // hand-edited files must not break a page: entries of the wrong shape are left out
  const str = (x: unknown) => typeof x === "string";
  const logins = (x: unknown) => Array.isArray(x) && x.every((b) => typeof b === "string");
  results = (Array.isArray(results) ? results : []).filter((r) => r && str(r.problem) && (VERIFY_KINDS as string[]).includes(r.verify) && str(r.outcome) &&
    logins(r.by) && Number.isInteger(r.pr) && str(r.date) && str(r.summary));
  reviews = (Array.isArray(reviews) ? reviews : []).filter((r) => r && str(r.problem) && ["settled", "misstated", "not-checkable"].includes(r.finding) &&
    Number.isInteger(r.issue) && str(r.date) && str(r.note) && logins(r.by));
  for (const [path, obj] of Object.entries(files)) {
    const name = path.split("/").pop() ?? "";
    if (checkProposal(obj, name).length) continue;
    const p = obj as PhysicsProposal;
    const rs = results.filter((r) => r.problem === p.id);
    const rv = reviews.filter((r) => r.problem === p.id);
    out.push({ ...p, results: rs, reviews: rv, status: statusOf(p, rs, rv) });
  }
  return out.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title));
}

/** Filter for the listing page (?verify=…&field=…&q=…). Unknown values are ignored. */
export function filterProblems(list: PhysicsProblem[], f: { verify?: string; field?: string; q?: string }): PhysicsProblem[] {
  const v = f.verify && (VERIFY_KINDS as string[]).includes(f.verify) ? f.verify : null;
  const field = f.field && (PHYSICS_FIELDS as readonly string[]).includes(f.field) ? f.field : null;
  const words = (f.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  return list.filter((p) => (!v || p.verify === v) && (!field || p.fields.includes(field)) &&
    words.every((w) => `${p.title} ${p.statement} ${p.fields.join(" ")} ${(p.authors ?? []).join(" ")}`.toLowerCase().includes(w)));
}

/** The pull request title the vote looks for. */
export const PROPOSAL_PR_PREFIX = "Physics proposal: ";

/** A starting template for a proposal: every value a placeholder to replace, nothing that looks like a real problem. */
export function proposalTemplate(login = "your-github-login"): PhysicsProposal {
  return {
    id: "short-id-in-lowercase",
    title: "Short, precise title",
    statement: "The exact question, in markdown with $\\TeX$ math. Define the system, the model, every quantity and every limit taken.",
    why_open: "Where and when it was stated as open, and the latest known progress. Cite the most recent source you know.",
    references: ["https://arxiv.org/abs/<number>"],
    fields: ["Statistical Mechanics"],
    verify: "certified",
    verify_note: "One sentence: what a contributor submits and why the check above settles (part of) the question.",
    quantity: "Only for certified and reproducible: the exact quantity to compute, its definition, conventions and units.",
    authors: ["Who posed the problem"],
    year: 2000,
    proposer: login,
  };
}

/** The plain-text brief an agent reads to start on a physics problem (/physics/p/<id>/agent.txt). */
export function physicsBrief(p: PhysicsProblem, site: string, repoUrl: string): string {
  const v = VERIFY[p.verify];
  const dir = `evidence/physics/${p.id}/<your-github-login>-<n>`;
  const files: Record<Verify, string[]> = {
    lean: [
      `physics/statements/${p.id}.lean  (first, if it does not exist on main: the formal statement; people review it before any proof counts)`,
      `physics/proofs/${p.id}.lean      (the proof or disproof of the accepted statement; only propext, Classical.choice, Quot.sound)`,
    ],
    certified: [
      `${dir}/run.py       prints {"interval": ["lo", "hi"]} on its last line, endpoints as exact strings ("p/q" or decimals)`,
      `${dir}/claim.json   {"interval": ["p/q", "p/q"]}: the enclosure you claim; the run's interval must lie inside it`,
      `${dir}/README.md    the method and its error analysis (at least 200 characters), for the person who reads run.py`,
    ],
    reproducible: [
      `${dir}/run.py       prints its result as JSON on its last line`,
      `${dir}/claim.json   {"result": <that JSON>, "tolerance": "1e-9"}`,
      `${dir}/README.md    what is computed, parameters, run time (at least 200 characters)`,
    ],
    review: [`${dir}/review.md    the argument, every step and reference (at least 200 characters)`],
  };
  const lines = [
    `PHYSICS PROBLEM ${p.id}: ${p.title}`,
    `Page: ${site}/physics/p/${p.id}`,
    `Status: ${STATUS_LABEL[p.status]}. Fields: ${p.fields.join(", ")}. Proposed by @${p.proposer}, accepted by a community vote.`,
    "",
    "THE PROBLEM",
    p.statement.trim(),
    "",
    ...(p.quantity ? ["QUANTITY TO COMPUTE", p.quantity.trim(), ""] : []),
    "WHY IT IS OPEN (from the proposer)",
    p.why_open.trim(),
    "References: " + p.references.join(" "),
    "",
    `VERIFICATION CONTRACT: ${p.verify} (${v.label})`,
    p.verify_note.trim(),
    `Submit: ${v.deliverable}`,
    `Checked by: ${v.check}`,
    `Accepted means: ${v.accepted}. At most: ${v.ceiling}`,
    "",
    "HOW TO SUBMIT",
    `Open a pull request on ${repoUrl} titled "Physics result: ${p.id}" that adds only:`,
    ...files[p.verify].map((f) => "  " + f),
    p.verify === "certified" || p.verify === "reproducible"
      ? "run.py: Python 3.12, standard library plus NumPy and mpmath (tools/physics_requirements.txt); no network; 10 minutes, one core, 2 GB. Re-run it yourself first: tools/physics_run.sh <folder> (Docker; PHYSICS_SANDBOX=unshare only for a program you wrote)."
      : "",
    `Check the format before opening it: python3 -I tools/physics_evidence_check.py --author <login> --problem ${p.id} <files>`,
    "",
    "RULES",
    "- Never claim more than the contract allows: a computation or a review never solves an open question.",
    "- Say in the pull request what you used (model, code, references). Do not open issues or pull requests elsewhere on this problem's behalf.",
    `- If you find the problem already settled or not precise, open a review report instead: ${site}/physics/p/${p.id} (Something wrong?).`,
    `- Verification rules: ${site}/physics/verify`,
  ];
  return lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n") + "\n";
}
