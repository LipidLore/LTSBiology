/**
 * Structures a problem's long-form text for the detail page so every heading and paragraph appears once.
 *
 * Catalogue problems carry a Markdown `statement_markdown` (with "## Scientific question", "## What is established", ...)
 * AND separate fields (`scientific_question`, `background`, `why_it_matters`, `what_would_count_as_progress`) that
 * usually repeat the same paragraphs. This module splits the statement into titled sections and drops any separate
 * field, or statement section, whose every paragraph is already shown elsewhere on the page. Pure, no I/O.
 */

export interface ProblemText {
  summary?: string | null;
  scientific_question?: string | null;
  statement_markdown?: string | null;
  background?: string | null;
  why_it_matters?: string | null;
  what_would_count_as_progress?: string | null;
}

export interface TextSection {
  /** Stable DOM id fragment (letters, digits, dashes). */
  id: string;
  title: string;
  /** Markdown body (rendered through the safe parser). */
  body: string;
}

export interface ProblemLayout {
  /** The scientific question, shown once as the highlighted lead. */
  question: string | null;
  /** Whether the summary adds anything beyond the question (otherwise it is not repeated as a lede). */
  showSummary: boolean;
  sections: TextSection[];
}

/** Lower-case, strip Markdown punctuation and collapse whitespace, so formatting differences do not hide a duplicate. */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[`*_#>\[\]()]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Splits Markdown into sections at level-1/2 headings. Text before the first heading has a null heading. */
export function splitSections(md: string): { heading: string | null; body: string }[] {
  const out: { heading: string | null; body: string[] }[] = [{ heading: null, body: [] }];
  let fence = false;
  for (const line of md.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const m = fence ? null : /^\s{0,3}#{1,2}\s+(.*?)\s*#*\s*$/.exec(line);
    if (m && m[1].trim()) out.push({ heading: m[1].trim(), body: [] });
    else out[out.length - 1].body.push(line);
  }
  return out
    .map((s) => ({ heading: s.heading, body: s.body.join("\n").trim() }))
    .filter((s) => s.heading !== null || s.body);
}

/** Paragraphs of a field, each without a short leading label such as "Established knowledge:" or "Open questions:". */
function paragraphs(s: string): string[] {
  return s
    .split(/\n{2,}/)
    .map((p) => p.trim().replace(/^[A-Z][A-Za-z ,'-]{2,40}:\s+/, ""))
    .map(normalizeText)
    .filter(Boolean);
}

/** True when every paragraph of `text` already appears (normalised) somewhere in `shown`. */
export function isCovered(text: string, shown: string[]): boolean {
  const ps = paragraphs(text);
  if (!ps.length) return true;
  const corpus = shown.map(normalizeText).join(" \u0000 ");
  return ps.every((p) => corpus.includes(p));
}

const slug = (s: string) => normalizeText(s).replace(/\s+/g, "-").slice(0, 60) || "section";
const QUESTION_RE = /^(the )?(scientific )?question$/i;

export function layoutProblem(p: ProblemText): ProblemLayout {
  const statement = (p.statement_markdown ?? "").trim();
  const parts = statement ? splitSections(statement) : [];
  let question = (p.scientific_question ?? "").trim() || null;
  if (!question) {
    const q = parts.find((s) => s.heading && QUESTION_RE.test(s.heading));
    if (q?.body) question = q.body;
  }
  const summary = (p.summary ?? "").trim();
  const showSummary = !!summary && !(question && isCovered(summary, [question]));

  const shown: string[] = [question ?? "", showSummary ? summary : ""];
  const sections: TextSection[] = [];
  const used = new Set<string>();
  const push = (title: string, body: string) => {
    let id = slug(title);
    while (used.has(id)) id += "-x";
    used.add(id);
    sections.push({ id, title, body });
    shown.push(body);
  };

  for (const s of parts) {
    if (!s.body) continue;
    if (s.heading && QUESTION_RE.test(s.heading) && isCovered(s.body, shown)) continue;
    if (isCovered(s.body, shown)) continue;
    push(s.heading ?? "Statement", s.body);
  }
  const titles = new Set(sections.map((s) => normalizeText(s.title)));
  for (const [title, text] of [
    ["Background", p.background],
    ["Why it matters", p.why_it_matters],
    ["What would count as progress", p.what_would_count_as_progress],
  ] as const) {
    const body = (text ?? "").trim();
    if (!body || isCovered(body, shown)) continue;
    push(titles.has(normalizeText(title)) ? `${title} (additional notes)` : title, body);
  }
  return { question, showSummary, sections };
}
