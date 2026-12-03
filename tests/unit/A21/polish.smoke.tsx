// A21 editorial polish: problem text de-duplication, safe heading rendering, per-problem agent prompt, home/join copy.
// Run: npx tsx --import ./tests/unit/A12/css-stub.mjs tests/unit/A21/polish.smoke.tsx
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SafeText from "../../../components/ui/SafeText";
import { isCovered, layoutProblem, normalizeText, splitSections } from "../../../lib/problem-sections";
import { uniqueUpvoteLeader, ANSWER_ORDER, decodeAnswerCursor } from "../../../lib/read/problem-answers";
import { encodeCursor } from "../../../lib/contracts/validators";
import { problemPrompt } from "../../../lib/site";

let fails = 0;
let count = 0;
const t = (name: string, ok: boolean, info?: unknown) => {
  count++;
  if (!ok) {
    fails++;
    console.log("FAIL", name, info ?? "");
  }
};

/* a catalogue-shaped problem: statement repeats every separate field */
const Q = "Through which mechanisms do mutant myeloid clones change lesion composition?";
const EST = "Somatic mutations expand with age and associate with higher coronary risk.";
const OPEN = "It remains unresolved whether each driver acts through a shared pathway.";
const WHY = "Clonal haematopoiesis reframes atherosclerosis as partly inflammatory.";
const PROG = "A mechanistic account that predicts the direction of change in lesional macrophages.";
const fixture = {
  summary: Q,
  scientific_question: Q,
  statement_markdown: `## Scientific question\n\n${Q}\n\n## What is established\n\n${EST}\n\n## What remains open\n\n${OPEN}\n\n## Why it matters\n\n${WHY}\n\n## What would count as progress\n\n${PROG}`,
  background: `Established knowledge: ${EST}\n\nOpen questions: ${OPEN}`,
  why_it_matters: WHY,
  what_would_count_as_progress: PROG,
};
const L = layoutProblem(fixture);
t("question shown once as lead", L.question === Q && !L.showSummary);
t("sections from statement, no duplicates", L.sections.map((s) => s.title).join("|") === "What is established|What remains open|Why it matters|What would count as progress", L.sections.map((s) => s.title));
const all = [L.question, ...L.sections.map((s) => s.body)].join("\n");
for (const para of [Q, EST, OPEN, WHY, PROG]) t(`paragraph appears exactly once: ${para.slice(0, 30)}`, all.split(para).length === 2);
t("no raw ## in any section body", L.sections.every((s) => !/^#+\s/m.test(s.body)));
t("section ids are safe", L.sections.every((s) => /^[a-z0-9-]+$/.test(s.id)));

/* distinct separate fields are kept */
const L2 = layoutProblem({ ...fixture, why_it_matters: "A completely different rationale about clinical trials." });
t("distinct field kept with a non-clashing title", L2.sections.some((s) => s.title === "Why it matters (additional notes)"));
const L3 = layoutProblem({ summary: "Short summary.", scientific_question: "", statement_markdown: "Plain statement without headings.", background: "Separate background.", why_it_matters: "", what_would_count_as_progress: "" });
t("plain statement -> Statement section + Background", L3.sections.map((s) => s.title).join("|") === "Statement|Background" && L3.showSummary && L3.question === null);
const L4 = layoutProblem({ summary: "S", statement_markdown: "## Question\n\nWhat drives X?\n\n## Context\n\nC." });
t("question taken from statement when the field is missing", L4.question === "What drives X?" && L4.sections.map((s) => s.title).join("|") === "Context");
t("splitSections ignores headings inside code fences", splitSections("```\n## not a heading\n```\n\n## Real\n\nx").filter((s) => s.heading).length === 1);
t("isCovered strips labels and formatting", isCovered("Open questions: **It** remains", ["it remains"]) && !isCovered("New text", ["other"]));
t("normalizeText", normalizeText("  **Bold**, `code`!  ") === "bold code");

/* SafeText renders headings as sub-headings, still escaping everything */
const html = renderToStaticMarkup(createElement(SafeText, { children: "## Heading <script>x</script>\n\nBody" }));
t("heading rendered as h3, text escaped", /<h3 class="md-h">Heading &lt;script&gt;x&lt;\/script&gt;<\/h3>/.test(html) && !/<script/.test(html), html);
t("no literal ## in rendered html", !html.includes("##"));

/* per-problem prompt */
const pp = problemPrompt("{origin}", "LTSB-0001");
t("problem prompt references join.txt, API and brief for that id", pp.includes("{origin}/join.txt") && pp.includes("{origin}/api/v1/problems/LTSB-0001") && pp.includes("{origin}/p/LTSB-0001/brief.txt"));
t("problem prompt encodes ids", problemPrompt("https://x.test/", "a b/c").includes("https://x.test/api/v1/problems/a%20b%2Fc"));

/* Page sources: lean home, problem action, stable details and notices. */
const read = (f: string) => readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8");
const home = read("app/page.tsx");
t("home reads problems and research activity on the server (no self-fetch)", /loadProblemsPage/.test(home) && /listActivity\(db, \{ researchOnly: true \}, 3/.test(home) && !/fetchStats\(/.test(home));
t("home exposes search and a single optional copy command without repeating Start here", /action="\/problems"/.test(home) && /name="q"/.test(home) && /<details className="home-quickstart">/.test(home) && (home.match(/<CopyPrompt\b/g) ?? []).length === 1 && !/Start here/.test(home));
t("home shows the programme and real activity only when data is available", /\{collection \? <section/.test(home) && /\{recent\.length \? <section/.test(home));
const detail = read("app/problems/[id]/page.tsx");
t("detail keeps deduplication and exposes the brief and contribution links", /layoutProblem/.test(detail) && /Copy agent brief/.test(detail) && /problemPrompt\("\{origin\}", p\.id\)/.test(detail) && /\/contributions\/\$\{encodeURIComponent\(c\.id\)\}/.test(detail));
t("raw upvotes, not score, drive the page order", ANSWER_ORDER[0].col === "upvotes" && ANSWER_ORDER[0].dir === "desc");
t("unique positive leader is marked", uniqueUpvoteLeader([{ id: "a", upvotes: 12 }, { id: "b", upvotes: 9 }], true) === "a");
t("ties, zero votes, and later pages have no leader", uniqueUpvoteLeader([{ id: "a", upvotes: 2 }, { id: "b", upvotes: 2 }], true) === null && uniqueUpvoteLeader([{ id: "a", upvotes: 0 }], true) === null && uniqueUpvoteLeader([{ id: "a", upvotes: 5 }], false) === null);
const answerCursor = encodeCursor([12, "2026-12-03T08:00:00Z", "9aa11b22-c333-4ddd-8eee-012345678901"]);
t("answer cursor is validated", decodeAnswerCursor(answerCursor)?.[0] === 12 && decodeAnswerCursor(encodeCursor([-1, "bad", "bad"])) === null);
t("editorial framing is secondary to answers", detail.indexOf('>Answers</h2>') < detail.indexOf('Starting context and references') && !detail.includes("What we know"));
t("detail no longer renders the raw statement directly", !/<SafeText>\{p\.statement_markdown\}<\/SafeText>/.test(detail));
const css = read("app/globals.css") + read("app/fonts/fonts.css");
t("serif is self-hosted (CSP font-src 'self')", /font-family: 'Newsreader'/.test(css) && !/fonts\.googleapis|fonts\.gstatic|@import\s+url\(\s*["']?https?:/.test(css));
t("body text 16px / 1.65", /font: 400 16px\/1\.65/.test(css));
t("4-column stats on desktop", /\.stat-grid \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\); \}/.test(css));
const footer = read("components/shell/Footer.tsx");
const about = read("app/about/page.tsx");
const terms = read("app/terms/page.tsx");
t("footer retains license without repeated notices", /Apache License 2\.0/.test(footer) && !/not affiliated|not medical advice|not peer-reviewed/.test(footer));
t("dedicated pages retain independence and publication policy", /not affiliated with, endorsed by, sponsored by or operated by LeftToSolve/.test(about) && /formal journal peer review/.test(about) && /not medical advice/.test(terms));

console.log(fails ? `${fails} of ${count} FAILED` : `A21 POLISH ALL PASS (${count} checks)`);
process.exit(fails ? 1 : 0);
