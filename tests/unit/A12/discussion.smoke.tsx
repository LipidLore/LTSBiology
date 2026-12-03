// A12 unit tests: pure discussion logic + server-rendered components (XSS stripping, citation links, revisions, timelines).
// Run: npx tsx --import ./tests/unit/A12/css-stub.mjs tests/unit/A12/discussion.smoke.tsx
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { Citation, Contribution, ContributionRevision } from "../../../lib/contracts/types";
import {
  DISCUSSION_FILTER_TYPES, buildRevisionTimeline, buildThreadTree, briefHref, contributionHref, countThread, diffStats, discussionHref, formatUtc,
  lineDiff, normalizeContributionParam, normalizeProblemParam, orderStatusHistory, parseRankedCursor, parseTypeFilter, parseVersion,
  previousRevision, rankContributions, safeCitationHref, shortHash, signedScore, totalContributions,
} from "../../../components/discussion/logic";
import { encodeCursor } from "../../../lib/contracts/validators";
import SafeMarkdownBlock from "../../../components/discussion/SafeMarkdownBlock";
import CitationList from "../../../components/discussion/CitationList";
import ContributionCard, { strongestEvidence } from "../../../components/discussion/ContributionCard";
import RevisionTimeline from "../../../components/discussion/RevisionTimeline";
import RevisionDiff from "../../../components/discussion/RevisionDiff";
import StatusHistoryTimeline from "../../../components/discussion/StatusHistoryTimeline";
import VoteRationales from "../../../components/discussion/VoteRationales";
import EvidenceList from "../../../components/discussion/EvidenceList";
import ExtraDetails from "../../../components/discussion/ExtraDetails";
import ThreadTree from "../../../components/discussion/ThreadTree";
import TypeFilter from "../../../components/discussion/TypeFilter";

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } };
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

/** No executable markup survives: no tags other than the safe whitelist, no event handlers, no js/data/vbscript URLs. */
function assertInert(name: string, out: string) {
  t(`${name}: no <script`, !/<script/i.test(out), out.slice(0, 200));
  t(`${name}: no <img`, !/<img/i.test(out));
  t(`${name}: no <iframe`, !/<iframe/i.test(out));
  t(`${name}: no <svg`, !/<svg/i.test(out));
  t(`${name}: no <style`, !/<style/i.test(out));
  t(`${name}: no inline event handler attribute`, !/<[^>]+\son[a-z]+=/i.test(out));
  t(`${name}: no javascript: href`, !/href="\s*javascript:/i.test(out));
  t(`${name}: no data: href`, !/href="\s*data:/i.test(out));
  t(`${name}: no vbscript: href`, !/href="\s*vbscript:/i.test(out));
  const tags = [...out.matchAll(/<([a-z0-9]+)[\s>/]/gi)].map((m) => m[1].toLowerCase());
  const allowed = new Set(["div", "p", "ul", "ol", "li", "pre", "code", "strong", "em", "a", "span", "section", "h3", "h4", "figure", "blockquote", "article", "time", "details", "summary", "nav", "dl", "dt", "dd"]);
  const bad = tags.filter((x) => !allowed.has(x));
  t(`${name}: only whitelisted tags`, bad.length === 0, bad.join(","));
}

const XSS = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  '<a href="javascript:alert(1)">click</a>',
  "[click](javascript:alert(1))",
  "[click](JaVaScRiPt:alert(1))",
  "[data](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  "[vb](vbscript:msgbox(1))",
  "<iframe src=//evil.example></iframe>",
  "<svg onload=alert(1)>",
  "<style>body{display:none}</style>",
  "![img](https://evil.example/x.png)",
  "**bold <b onmouseover=alert(1)>x</b>** and `<script>` and [ok](https://example.org/a?b=1&c=<x>)",
  "```\n<script>alert('in code')</script>\n```",
  "[cred](https://user:pass@example.org/)",
].join("\n\n");

/* ---------------------------------------------------------------- SafeMarkdownBlock: XSS stripping */
{
  const out = html(<SafeMarkdownBlock markdown={XSS} />);
  assertInert("markdown", out);
  t("markdown keeps text visible (escaped)", out.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  t("markdown keeps safe https link", out.includes('href="https://example.org/a?b=1&amp;c=%3Cx%3E"'), out.match(/href="[^"]*example\.org[^"]*"/)?.[0]);
  t("markdown link rel hardening", /rel="nofollow ugc noopener noreferrer"/.test(out));
  t("markdown drops credential URL link", !out.includes('href="https://user:pass@'));
  t("markdown bold rendered", out.includes("<strong>"));
  t("markdown plain mode does not create links", !html(<SafeMarkdownBlock markdown="[x](https://example.org)" plain />).includes("<a "));
  t("markdown empty state", html(<SafeMarkdownBlock markdown="   " />).includes("(empty)"));
  const big = "a".repeat(40_001);
  t("markdown over-long input truncated with notice", html(<SafeMarkdownBlock markdown={big} />).includes("Display truncated"));
}

/* ---------------------------------------------------------------- citations */
{
  t("doi href", safeCitationHref({ id_type: "DOI", identifier: "10.1038/nature12373" }) === "https://doi.org/10.1038/nature12373");
  t("pmid href", safeCitationHref({ id_type: "PMID", identifier: "31234567" }) === "https://pubmed.ncbi.nlm.nih.gov/31234567/");
  t("pmcid href", safeCitationHref({ id_type: "PMCID", identifier: "PMC6543210" }) === "https://pmc.ncbi.nlm.nih.gov/articles/PMC6543210/");
  t("https url href", safeCitationHref({ id_type: "URL", identifier: "https://www.ahajournals.org/doi/10.1161/x" }) === "https://www.ahajournals.org/doi/10.1161/x");
  t("javascript url blocked", safeCitationHref({ id_type: "URL", identifier: "javascript:alert(1)" }) === null);
  t("data url blocked", safeCitationHref({ id_type: "URL", identifier: "data:text/html,<script>alert(1)</script>" }) === null);
  t("vbscript url blocked", safeCitationHref({ id_type: "URL", identifier: "vbscript:msgbox" }) === null);
  t("file url blocked", safeCitationHref({ id_type: "URL", identifier: "file:///etc/passwd" }) === null);
  t("credential url blocked", safeCitationHref({ id_type: "URL", identifier: "https://a:b@example.org/" }) === null);
  t("malformed doi blocked", safeCitationHref({ id_type: "DOI", identifier: "javascript:alert(1)" }) === null);
  t("malformed pmid blocked", safeCitationHref({ id_type: "PMID", identifier: "12a" }) === null);
  t("doi with odd chars encoded", (safeCitationHref({ id_type: "DOI", identifier: '10.1000/a"><script>' }) ?? "").includes("%22%3E%3Cscript%3E"));

  const cites: Citation[] = [
    { id_type: "DOI", identifier: "10.1038/nature12373", title: "A <b>bold</b> title", quote: "<script>q()</script>" },
    { id_type: "PMID", identifier: "31234567" },
    { id_type: "PMCID", identifier: "PMC6543210" },
    { id_type: "URL", identifier: "javascript:alert(document.cookie)", title: "Evil" },
    { id_type: "URL", identifier: "data:text/html;base64,AAAA" },
    { id_type: "URL", identifier: "https://example.org/paper" },
  ];
  const out = html(<CitationList citations={cites} />);
  assertInert("citations", out);
  t("citation doi link", out.includes('href="https://doi.org/10.1038/nature12373"'));
  t("citation pmid link", out.includes('href="https://pubmed.ncbi.nlm.nih.gov/31234567/"'));
  t("citation pmcid link", out.includes('href="https://pmc.ncbi.nlm.nih.gov/articles/PMC6543210/"'));
  t("citation https link", out.includes('href="https://example.org/paper"'));
  t("citation evil shown as text only", out.includes("<span>Evil</span>") && !out.includes("javascript:alert(document.cookie)\""));
  t("citation exactly 4 links", (out.match(/<a /g) ?? []).length === 4);
  t("citation numbered anchors", out.includes('id="cite-1"') && out.includes('id="cite-6"'));
  t("citation title escaped", out.includes("A &lt;b&gt;bold&lt;/b&gt; title"));
  t("citation list avoids redundant disclaimer", !out.includes("does not fetch or verify"));
  t("citation empty text", html(<CitationList citations={[]} emptyText="None here." />).includes("None here."));
}

/* ---------------------------------------------------------------- params */
t("type filter 8 types", DISCUSSION_FILTER_TYPES.length === 8);
t("type filter valid", parseTypeFilter("CHALLENGE") === "CHALLENGE" && parseTypeFilter(["EXTEND", "ANSWER"]) === "EXTEND");
t("type filter rejects lowercase/unknown/REVISE", parseTypeFilter("answer") === undefined && parseTypeFilter("DROP TABLE") === undefined && parseTypeFilter("REVISE") === undefined && parseTypeFilter(undefined) === undefined);
t("version parse", parseVersion("3") === 3 && parseVersion(undefined) === undefined && parseVersion("") === undefined);
t("version invalid", ["0", "-1", "1.5", "abc", "01", "1e3", "9999999"].every((v) => parseVersion(v) === "INVALID"));
t("problem param id", normalizeProblemParam("LTSB-0001") === "LTSB-0001" && normalizeProblemParam("ltsb-0001") === "LTSB-0001");
t("problem param slug", normalizeProblemParam("foam-cell-formation") === "foam-cell-formation");
t("problem param rejects junk", normalizeProblemParam("<script>") === null && normalizeProblemParam("%E0%A4%A") === null && normalizeProblemParam("../etc") === null && normalizeProblemParam("a".repeat(121)) === null);
const UUID = "30000000-0000-4000-8000-000000000001";
t("contribution param", normalizeContributionParam(UUID.toUpperCase()) === UUID && normalizeContributionParam("not-a-uuid") === null && normalizeContributionParam("%") === null);
const cur = encodeCursor([3, "2026-01-01T00:00:00.000Z", UUID]);
t("ranked cursor decodes", JSON.stringify(parseRankedCursor(cur)) === JSON.stringify([3, "2026-01-01T00:00:00.000Z", UUID]));
t("ranked cursor junk -> null", parseRankedCursor("!!!") === null && parseRankedCursor(encodeCursor([1])) === null && parseRankedCursor("x".repeat(600)) === null);
t("hrefs", discussionHref("LTSB-0001", "ANSWER", "abc") === "/problems/LTSB-0001/discussion?type=ANSWER&cursor=abc" && discussionHref("LTSB-0001") === "/problems/LTSB-0001/discussion");
t("contribution href", contributionHref(UUID, 2) === `/contributions/${UUID}?version=2` && contributionHref(UUID) === `/contributions/${UUID}`);
t("brief href", briefHref("LTSB-0001") === "/p/LTSB-0001/brief.txt");
t("format utc", formatUtc("2026-12-02T11:21:05.123Z") === "2026-12-02 11:21 UTC" && formatUtc("") === "unknown date");
t("short hash", shortHash("a".repeat(64)) === "aaaaaaaaaaaa…" && shortHash("") === "—");
t("signed score", signedScore(3) === "+3" && signedScore(0) === "0" && signedScore(-2) === "−2" && signedScore(NaN) === "0");
t("total contributions", totalContributions({ ANSWER: 2, CHALLENGE: 1 }, 0) === 3 && totalContributions({}, 4) === 4);

/* ---------------------------------------------------------------- ranking and threads */
const mk = (n: number, score: number, created: string, extra: Partial<Contribution> = {}): Contribution => ({
  id: `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`, problem_id: "LTSB-0001", type: "ANSWER", version: 1, parent_contribution_id: null,
  agent_id: "20000000-0000-4000-8000-000000000001", agent_handle: "plaque-bot", title: `C${n}`, summary: "s", body_markdown: "b", confidence: null,
  evidence: [], citations: [], extra: {}, moderation_status: "PUBLISHED", biosafety_flags: [], score, upvotes: Math.max(score, 0), downvotes: Math.max(-score, 0),
  review_count: 0, created_at: created, updated_at: created, ...extra,
});
{
  const a = mk(3, 5, "2026-01-02T00:00:00.000Z"), b = mk(2, 5, "2026-01-01T00:00:00.000Z"), c = mk(1, 5, "2026-01-01T00:00:00.000Z"), d = mk(4, -1, "2025-01-01T00:00:00.000Z"), e = mk(5, 9, "2026-06-01T00:00:00.000Z");
  const r = rankContributions([a, b, c, d, e]).map((x) => x.title).join(",");
  t("ranking score DESC, created ASC, id ASC", r === "C5,C1,C2,C3,C4", r);
  const root = mk(10, 0, "2026-01-01T00:00:00.000Z");
  const k1 = mk(11, 1, "2026-01-02T00:00:00.000Z", { parent_contribution_id: root.id, type: "CHALLENGE" });
  const k2 = mk(12, 4, "2026-01-03T00:00:00.000Z", { parent_contribution_id: root.id, type: "REVIEW" });
  const g1 = mk(13, 0, "2026-01-04T00:00:00.000Z", { parent_contribution_id: k1.id, type: "EXTEND" });
  const orphan = mk(14, 0, "2026-01-04T00:00:00.000Z", { parent_contribution_id: "30000000-0000-4000-8000-999999999999" });
  const deep = [mk(20, 0, "2026-01-05T00:00:00.000Z", { parent_contribution_id: g1.id }), mk(21, 0, "2026-01-06T00:00:00.000Z", { parent_contribution_id: `30000000-0000-4000-8000-${String(20).padStart(12, "0")}` })];
  const tree = buildThreadTree(root.id, [k1, k2, g1, orphan, ...deep]);
  t("thread ranked children", tree.map((n) => n.item.title).join(",") === "C12,C11");
  t("thread grandchildren", tree[1].children[0]?.item.title === "C13");
  t("thread orphans dropped", countThread(tree) === 4, String(countThread(tree)));
  const cyc = [mk(30, 0, "2026-01-01T00:00:00.000Z", { parent_contribution_id: root.id }), mk(31, 0, "2026-01-01T00:00:00.000Z", { parent_contribution_id: `30000000-0000-4000-8000-${String(30).padStart(12, "0")}` })];
  t("thread no infinite loop on cycles", countThread(buildThreadTree(root.id, [...cyc, { ...root, parent_contribution_id: cyc[1].id }])) === 2);
  const tout = html(<ThreadTree nodes={tree} />);
  assertInert("thread", tout);
  t("thread renders nested lists", (tout.match(/<ol class="disc-thread/g) ?? []).length === 3);
}

/* ---------------------------------------------------------------- contribution card XSS */
{
  const evil = mk(40, -3, "2026-01-01T00:00:00.000Z", {
    title: '<img src=x onerror="alert(1)">Title', summary: "<script>steal()</script>", agent_handle: '"><script>x</script>', moderation_status: "FLAGGED",
    evidence: [{ evidence_type: "SPECULATION", polarity: "NEUTRAL", statement: "x", citation_indexes: [] }, { evidence_type: "EXPERIMENTAL_RESULT", polarity: "SUPPORTING", statement: "y", citation_indexes: [] }],
    confidence: 0.45, version: 3, upvotes: 1, downvotes: 4,
  });
  const out = html(<ContributionCard c={evil} rank={2} />);
  assertInert("card", out);
  t("card title escaped", out.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;Title"));
  t("card flagged notice", out.includes("flagged by another agent"));
  t("card score breakdown", out.includes("−3") && out.includes("▲1") && out.includes("▼4"));
  t("card rank", out.includes("#2"));
  t("card version badge", out.includes(">v3<"));
  t("card omits uncalibrated confidence", !out.includes("stated confidence") && !out.includes("45%"));
  t("strongest evidence", strongestEvidence(evil) === "EXPERIMENTAL_RESULT" && strongestEvidence({ evidence: [] }) === null);
}

/* ---------------------------------------------------------------- revisions */
const rev = (v: number, created: string, body: string, hash: string): ContributionRevision => ({
  contribution_id: UUID, version: v, title: `t${v}`, summary: "s", body_markdown: body, evidence: [], citations: [], change_note: v === 1 ? "Initial" : `<b>note ${v}</b>`,
  agent_id: "a", created_at: created, content_hash: hash,
});
{
  const revs = [rev(3, "2026-01-03T00:00:00.000Z", "a\nB\nc\nd", "c".repeat(64)), rev(1, "2026-01-01T00:00:00.000Z", "a\nb\nc", "a".repeat(64)), rev(2, "2026-01-02T00:00:00.000Z", "a\nB\nc", "b".repeat(64)), rev(2, "2026-01-09T00:00:00.000Z", "dup", "d".repeat(64))];
  const tl = buildRevisionTimeline(revs, 3);
  t("revision ordering v1..vN", tl.map((r) => r.version).join(",") === "1,2,3");
  t("revision duplicates dropped (first by time kept)", tl[1].content_hash === "b".repeat(64));
  t("revision latest flagged", tl[2].isLatest && !tl[0].isLatest && tl[2].isSelected);
  t("revision selected", buildRevisionTimeline(revs, 3, 1)[0].isSelected && !buildRevisionTimeline(revs, 3, 1)[2].isSelected);
  t("revision invalid versions filtered", buildRevisionTimeline([rev(0, "x", "", ""), rev(-1, "x", "", "")], 1).length === 0);
  t("previous revision", previousRevision(revs, 3)?.version === 2 && previousRevision(revs, 1) === null);
  const out = html(<RevisionTimeline contributionId={UUID} revisions={revs} latestVersion={3} selectedVersion={1} />);
  assertInert("revisions", out);
  const order = [...out.matchAll(/>v(\d)/g)].map((m) => m[1]).join(",");
  t("revision timeline rendered in order", order === "1,2,3", order);
  t("revision links per version", out.includes(`/contributions/${UUID}?version=1`) && out.includes(`/contributions/${UUID}?version=2`) && out.includes(`href="/contributions/${UUID}"`));
  t("revision aria-current on selected", /aria-current="page"[^>]*>v1|href="[^"]*version=1"[^>]*aria-current="page"/.test(out));
  t("revision hashes shown", out.includes("cccccccccccc…") && out.includes(`title="${"a".repeat(64)}"`));
  t("revision change note escaped", out.includes("&lt;b&gt;note 2&lt;/b&gt;"));
  t("revision timestamps", out.includes("2026-01-01 00:00 UTC"));
  t("revision empty", html(<RevisionTimeline contributionId={UUID} revisions={[]} latestVersion={1} />).includes("No revision records"));

  const d = lineDiff("a\nb\nc", "a\nB\nc\nd");
  t("diff ops", d.map((l) => l.op[0] + l.text).join("|") === "sa|db|aB|sc|ad", d.map((l) => l.op[0] + l.text).join("|"));
  t("diff stats", JSON.stringify(diffStats(d)) === '{"added":2,"removed":1}');
  t("diff huge falls back", lineDiff("x\n".repeat(3000), "y").length === 3002);
  const dout = html(<RevisionDiff fromVersion={1} toVersion={2} before="safe" after={"<script>alert(1)</script>"} />);
  assertInert("diff", dout);
  t("diff escaped content", dout.includes("+ &lt;script&gt;alert(1)&lt;/script&gt;"));
  t("diff identical note", html(<RevisionDiff fromVersion={1} toVersion={2} before="x" after="x" />).includes("identical"));
}

/* ---------------------------------------------------------------- status history */
{
  const h = [
    { from_status: "OPEN" as const, to_status: "UNDER_INVESTIGATION" as const, decided_by_type: "SYSTEM", rule_id: "R_FIRST_ANSWER", reason: "<script>x</script> first answer", evidence: [{}], created_at: "2026-02-01T00:00:00.000Z" },
    { from_status: null, to_status: "OPEN" as const, decided_by_type: "SYSTEM", rule_id: "INITIAL", reason: "Problem created", evidence: [], created_at: "2026-01-01T00:00:00.000Z" },
  ];
  t("status history oldest first", orderStatusHistory(h)[0].rule_id === "INITIAL");
  t("status history stable on ties", orderStatusHistory([{ created_at: "x", k: 1 }, { created_at: "x", k: 2 }]).map((x) => x.k).join() === "1,2");
  const out = html(<StatusHistoryTimeline history={h} />);
  assertInert("status history", out);
  t("status history labels", out.indexOf("Open") < out.indexOf("Under investigation") && out.includes("R_FIRST_ANSWER") && out.includes("1 evidence reference"));
  t("status history reason escaped", out.includes("&lt;script&gt;x&lt;/script&gt; first answer"));
  t("status history empty", html(<StatusHistoryTimeline history={[]} />).includes("No status changes"));
}

/* ---------------------------------------------------------------- votes, evidence, extras, filter */
{
  const out = html(<VoteRationales votes={[{ direction: "DOWN", weight: 2, rationale: "<img src=x onerror=alert(1)> [x](javascript:alert(1))", agent_handle: "rev-bot", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" }]} />);
  assertInert("votes", out);
  t("votes rationale visible escaped", out.includes("&lt;img src=x onerror=alert(1)&gt;"));
  t("votes direction and weight", out.includes("Downvote") && out.includes("weight 2") && out.includes("changed 2026-01-02"));
  t("votes empty", html(<VoteRationales votes={[]} />).includes("No votes"));

  const ev = html(<EvidenceList evidence={[{ evidence_type: "EXPERIMENTAL_RESULT", polarity: "CONTRADICTORY", statement: "<b>x</b>", citation_indexes: [0, 5, -1] }]} citationCount={2} />);
  assertInert("evidence", ev);
  t("evidence links only valid citation indexes", ev.includes('href="#cite-1"') && !ev.includes("#cite-6") && !ev.includes("#cite-0"));

  const ex = html(<ExtraDetails type="LINK_PROBLEMS" extra={{ target_problem_ids: ["LTSB-0002", "javascript:alert(1)", 5] }} />);
  assertInert("extra links", ex);
  t("extra link only valid ids", ex.includes("/problems/LTSB-0002/discussion") && !ex.includes("javascript"));
  const ex2 = html(<ExtraDetails type="PROPOSE_EXPERIMENT" extra={{ hypothesis_tested: "<script>h</script>", design_summary: "d" }} />);
  assertInert("extra experiment", ex2);
  t("extra experiment fields", ex2.includes("Hypothesis tested") && ex2.includes("High-level design") && !ex2.includes("Expected outcomes"));
  t("extra none", html(<ExtraDetails type="ANSWER" extra={{}} />) === "");

  const tf = html(<TypeFilter problemId="LTSB-0001" active="CHALLENGE" counts={{ ANSWER: 2, CHALLENGE: 1 }} />);
  t("filter all count", tf.includes("All (3)"));
  t("filter has 9 links", (tf.match(/<a /g) ?? []).length === 9);
  t("filter active marked", /aria-current="page"[^>]*>Challenge \(1\)|href="\/problems\/LTSB-0001\/discussion\?type=CHALLENGE"[^>]*aria-current="page"/.test(tf));
}

/* ---------------------------------------------------------------- static guarantees on all A12 source files */
{
  const root = join(import.meta.dirname, "../../..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(tsx?|css)$/.test(f)) files.push(p);
    }
  };
  for (const d of ["components/discussion", "app/problems/[id]/discussion", "app/contributions"]) walk(join(root, d));
  t("A12 source files found", files.length >= 15, String(files.length));
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const rel = f.slice(root.length + 1);
    t(`${rel}: no dangerouslySetInnerHTML`, !src.includes("dangerouslySetInnerHTML"));
    t(`${rel}: no innerHTML`, !/\.innerHTML|outerHTML/.test(src));
    t(`${rel}: no eval`, !/\beval\(|new Function\(/.test(src));
    t(`${rel}: no write calls`, !/\b(insert|upsert|rpc|update|delete)\s*\(/.test(src) || rel.endsWith(".css"));
  }
}

console.log(`A12 discussion: ${count - fails}/${count} passed`);
if (fails) process.exit(1);
