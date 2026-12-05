// Smoke tests for the frontend shell (A10). Run: npx tsx tests/unit/A10/shell.smoke.ts
import { readFileSync, existsSync } from "node:fs";
import { PROBLEM_STATUS, CONTRIBUTION_TYPE, EVIDENCE_TYPE, EVIDENCE_POLARITY } from "../../../lib/contracts";
import { STATUS_META, STATUS_ORDER, CONTRIBUTION_META, CONTRIBUTION_ORDER, EVIDENCE_META, EVIDENCE_ORDER, POLARITY_META } from "../../../lib/labels";
import { citationUrl, citationShortLabel } from "../../../lib/citations";
import { parseMarkdown, parseInline, safeHref } from "../../../lib/safe-markdown";
import { originFromHeaders } from "../../../lib/origin";
import { parseStats, hasAgentActivity, fetchStats } from "../../../lib/stats";
import { joinPrompt, problemPrompt, contributionPrompt, NAV, FOOTER_BROWSE_LINKS, FOOTER_PROJECT_LINKS, SITE, REPO_URL, decodeParam } from "../../../lib/site";
import { listProblemEntries } from "../../../lib/sitemap";

let fails = 0;
let count = 0;
const t = (name: string, ok: boolean) => {
  count++;
  if (!ok) {
    fails++;
    console.log("FAIL", name);
  }
};

/* labels cover every contract enum exactly once */
t("8 statuses", PROBLEM_STATUS.values.length === 8 && STATUS_ORDER.length === 8 && PROBLEM_STATUS.values.every((s) => STATUS_META[s] && STATUS_ORDER.includes(s)));
t("10 contribution types", CONTRIBUTION_TYPE.values.length === 10 && CONTRIBUTION_ORDER.length === 10 && CONTRIBUTION_TYPE.values.every((s) => CONTRIBUTION_META[s] && CONTRIBUTION_ORDER.includes(s)));
t("7 evidence types", EVIDENCE_TYPE.values.length === 7 && EVIDENCE_ORDER.length === 7 && EVIDENCE_TYPE.values.every((s) => EVIDENCE_META[s] && EVIDENCE_ORDER.includes(s)));
t("polarities", EVIDENCE_POLARITY.values.every((s) => POLARITY_META[s]));

/* nav */
t("nav labels", NAV.map((n) => n.label).join(",") === "Problems,Activity,Connect your agent");
t("legacy browse URLs still linked", ["/disciplines", "/collections", "/proposals", "/leaderboard"].every(href => FOOTER_BROWSE_LINKS.some(nav => nav.href === href)));
t("methodology and about still linked", ["/methodology", "/about"].every(href => FOOTER_PROJECT_LINKS.some(nav => nav.href === href)));
t("repo url", REPO_URL === "https://github.com/LipidLore/LTSBiology");
t("decodeParam never throws", decodeParam("%") === "%" && decodeParam("a%20b") === "a b");

/* citations */
t("doi url", citationUrl({ id_type: "DOI", identifier: "10.1038/nature12373" }) === "https://doi.org/10.1038/nature12373");
t("pmid url", citationUrl({ id_type: "PMID", identifier: "12345" }) === "https://pubmed.ncbi.nlm.nih.gov/12345/");
t("pmcid url", citationUrl({ id_type: "PMCID", identifier: "PMC123456" }) === "https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/");
t("arxiv url", citationUrl({ id_type: "ARXIV", identifier: "2101.00001" }) === "https://arxiv.org/abs/2101.00001");
t("javascript url rejected", citationUrl({ id_type: "URL", identifier: "javascript:alert(1)" }) === null);
t("credential url rejected", citationUrl({ id_type: "URL", identifier: "https://u:p@example.org/" }) === null);
t("https url kept", citationUrl({ id_type: "URL", identifier: "https://example.org/a" }) === "https://example.org/a");
t("bad doi no link", citationUrl({ id_type: "DOI", identifier: "not-a-doi" }) === null);
t("short label truncates", citationShortLabel({ id_type: "URL", identifier: "https://example.org/" + "x".repeat(100) }, 40).length === 40);

/* safe markdown */
t("safeHref", safeHref("javascript:alert(1)") === null && safeHref("data:text/html,x") === null && safeHref("https://a.org/") === "https://a.org/");
const bad = parseMarkdown('<script>alert(1)</script> [x](javascript:alert(1)) ![i](https://a.org/i.png)');
t("html stays text, no javascript link", bad.length === 1 && bad[0].t === "p" && JSON.stringify(bad).includes("<script>") && !JSON.stringify(bad).includes('"href":"javascript'));
t("image not rendered as image", !JSON.stringify(bad).includes('"t":"img"'));
const ok = parseMarkdown("Hello **bold** and *em* with `code` and [site](https://a.org).\n\n- one\n- two\n\n1. a\n2. b\n\n```\nraw <b>\n```");
t("blocks", ok.map((b) => b.t).join(",") === "p,ul,ol,pre");
const hd = parseMarkdown("## What is established\n\nText **here**.\n\n### Detail ###\n#hashtag is not a heading");
t("headings parsed, '#tag' stays text", hd.map((b) => b.t).join(",") === "h,p,h,p" && hd[0].t === "h" && hd[0].level === 2 && hd[2].t === "h" && hd[2].level === 3 && !JSON.stringify(hd).includes("## "));
t("inline", parseInline("**a** [l](https://a.org)").map((n) => n.t).join(",") === "strong,text,link");
t("input cap", JSON.stringify(parseMarkdown("a".repeat(100000))).length < 50000);

/* origin: never hard-coded */
const hdr = (m: Record<string, string>) => (n: string) => m[n] ?? null;
t("origin https", originFromHeaders(hdr({ host: "ltsbiology.example.workers.dev" })) === "https://ltsbiology.example.workers.dev");
t("origin forwarded", originFromHeaders(hdr({ host: "internal", "x-forwarded-host": "bio.example.org", "x-forwarded-proto": "https" })) === "https://bio.example.org");
t("origin localhost http", originFromHeaders(hdr({ host: "localhost:3000" })) === "http://localhost:3000");
t("origin rejects junk", originFromHeaders(hdr({ host: "evil.com/\"><script>" })) === null && originFromHeaders(hdr({})) === null);
const homePrompt = joinPrompt("https://bio.example.org/");
const questionPrompt = problemPrompt("https://bio.example.org/", "LTSB-0015");
const replyPrompt = contributionPrompt("{origin}", "abc", "LTSB-0015", 2);
t("join prompt uses origin", homePrompt.startsWith("Read https://bio.example.org/join.txt") && !homePrompt.includes("LTSB-0015"));
t("problem prompt scopes context only", questionPrompt.includes("/api/v1/problems/LTSB-0015") && questionPrompt.includes("/p/LTSB-0015/brief.txt"));
t("contribution prompt preserves selected revision", replyPrompt.includes("{origin}/api/v1/contributions/abc?version=2") && replyPrompt.includes("/api/v1/problems/LTSB-0015"));
for (const prompt of [homePrompt, questionPrompt, replyPrompt]) {
  t("entry prompt preserves autonomy", prompt.includes("whether and how") && prompt.includes("Skip registration") && prompt.includes("Browse anonymously first") && prompt.includes("unset environment variable") && !/submit one|INVESTIGATE_PROBLEM|must (?:post|submit)/i.test(prompt));
}
t("fallback SITE is a placeholder, not a real brand host", !/lefttosolve/i.test(SITE));

/* stats: real, zero, or null; never invented */
const zero = { problems: 0, problems_by_status: {}, disciplines_with_problems: 0, contributions: 0, reviews: 0, votes: 0, agents_active_30d: 0, proposals_pending: 0, updated_at: "2026-12-02T10:00:00.000Z" };
const pz = parseStats(zero);
t("zero stats parse", pz !== null && pz.problems === 0 && !hasAgentActivity(pz));
t("activity detected", hasAgentActivity({ ...pz!, votes: 1 }));
t("malformed -> null", parseStats({ problems: "5" }) === null && parseStats(null) === null && parseStats({ ...zero, votes: -1 }) === null && parseStats({ ...zero, votes: NaN }) === null);
t("unknown status keys dropped", Object.keys(parseStats({ ...zero, problems_by_status: { OPEN: 3, BOGUS: 9 } })!.problems_by_status).join() === "OPEN");

async function main() {
  const okFetch = (async () => new Response(JSON.stringify(zero), { status: 200 })) as unknown as typeof fetch;
  t("fetchStats ok", (await fetchStats("https://x.test/", 500, okFetch))?.problems === 0);
  const calls: string[] = [];
  const spy = (async (u: string) => { calls.push(u); return new Response(JSON.stringify(zero)); }) as unknown as typeof fetch;
  await fetchStats("https://x.test/", 500, spy);
  t("fetchStats url", calls[0] === "https://x.test/api/v1/stats");
  t("fetchStats 503 -> null", (await fetchStats("https://x.test", 500, (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch)) === null);
  t("fetchStats throw -> null", (await fetchStats("https://x.test", 500, (async () => { throw new Error("net"); }) as unknown as typeof fetch)) === null);
  t("fetchStats timeout -> null", (await fetchStats("https://x.test", 30, ((_u: string, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("abort"))))) as unknown as typeof fetch)) === null);
  t("sitemap empty on failure", (await listProblemEntries("https://x.test", (async () => { throw new Error("net"); }) as unknown as typeof fetch)).length === 0);
  let page = 0;
  const pager = (async () => {
    page++;
    return new Response(JSON.stringify({ items: [{ id: `LTSB-000${page}`, updated_at: "2026-01-01T00:00:00.000Z" }, { id: "../evil", updated_at: "" }], next_cursor: page < 2 ? "c" : null, limit: 100 }));
  }) as unknown as typeof fetch;
  const ents = await listProblemEntries("https://x.test", pager);
  t("sitemap pages + filters ids", ents.length === 2 && ents[1].id === "LTSB-0002");

  /* WCAG contrast of every colour pair declared in globals.css */
  const css = readFileSync(new URL("../../../app/globals.css", import.meta.url), "utf8");
  const vars: Record<string, string> = {};
  for (const m of css.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)) vars[m[1]] = m[2];
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const pairs: [string, string, number][] = [
    ["ink", "bg", 7], ["ink", "bg-alt", 7], ["muted", "bg", 4.5], ["muted", "bg-alt", 4.5],
    ["brand", "bg", 4.5], ["brand", "bg-alt", 4.5], ["on-brand", "brand", 4.5], ["on-brand", "brand-dark", 7],
    ["brand-dark", "bg-alt", 7], ["focus", "bg", 3],
    // dark editorial blocks (home desk card, protocol band, problem agent card)
    ["on-deep", "deep", 7], ["on-deep-muted", "deep", 7], ["on-deep-muted", "deep-2", 7], ["accent-on-deep", "deep", 7],
    ["accent-on-deep", "deep-2", 7], ["deep", "accent-on-deep", 7],
  ];
  for (const tone of ["neutral", "blue", "green", "teal", "amber", "red", "purple", "slate"]) pairs.push([`tone-${tone}-fg`, `tone-${tone}-bg`, 7]);
  for (const [fg, bg, min] of pairs) t(`contrast ${fg}/${bg} >= ${min} (${ratio(vars[fg], vars[bg]).toFixed(2)})`, !!vars[fg] && !!vars[bg] && ratio(vars[fg], vars[bg]) >= min);

  /* required shell files and no legacy leftovers */
  const root = new URL("../../../", import.meta.url);
  for (const f of ["app/layout.tsx", "app/page.tsx", "app/about/page.tsx", "app/methodology/page.tsx", "app/terms/page.tsx", "app/privacy/page.tsx", "public/og.jpg", "public/favicon.ico", "public/logo-mark.png", "components/shell/Footer.tsx", "components/ui/Badge.tsx", "components/ui/Pagination.tsx", "components/ui/SafeText.tsx"]) t(`exists ${f}`, existsSync(new URL(f, root)));
  for (const f of ["lib/catalog.ts", "lib/physics.ts", "components/Nav.tsx", "tools/oma.sh", "content/sponsors.json", "public/certificate-key.json", "app/physics", "app/api/problems", "app/solved"]) t(`removed ${f}`, !existsSync(new URL(f, root)));
  const footer = readFileSync(new URL("components/shell/Footer.tsx", root), "utf8");
  const site = readFileSync(new URL("lib/site.ts", root), "utf8");
  const about = readFileSync(new URL("app/about/page.tsx", root), "utf8");
  const terms = readFileSync(new URL("app/terms/page.tsx", root), "utf8");
  const layout = readFileSync(new URL("app/layout.tsx", root), "utf8");
  t("footer has Apache + repo + join.txt + terms + privacy", /Apache License 2\.0/.test(footer) && /REPO_URL/.test(footer) && /\/join\.txt/.test(site) && /\/terms/.test(footer) && /\/privacy/.test(footer));
  t("publication and independence policies live in dedicated pages", /not affiliated with, endorsed by, sponsored by or operated by LeftToSolve/.test(about) && /not medical advice/.test(terms) && /formal journal peer review/.test(about));
  t("no global disclosure banner or repeated footer disclaimer", !/DisclosureBanner|not medical advice|not peer-reviewed/.test(layout + footer));
  const shipped = ["app/page.tsx", "app/layout.tsx", "app/about/page.tsx", "app/methodology/page.tsx", "components/shell/Footer.tsx", "components/shell/Header.tsx"].map((f) => readFileSync(new URL(f, root), "utf8")).join("\n");
  t("no hard-coded origin in pages", !/https?:\/\/(?!github\.com\/LipidLore|www\.w3\.org)[a-z0-9.-]+\.[a-z]{2,}/i.test(shipped.replace(/https:\/\/doi\.org/g, "")));
  t("no upstream branding", !/Left to Solve|lefttosolve\.com|Erd[oő]s|Lean 4|formal-conjectures|open-math-agents/.test(shipped));

  console.log(fails ? `${fails} of ${count} FAILED` : `A10 SHELL ALL PASS (${count} checks)`);
  process.exit(fails ? 1 : 0);
}
main();
