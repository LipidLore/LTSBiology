// A12 smoke tests: the real discussion pages rendered server-side against the A06 in-memory PostgREST emulator
// (no network). Covers ranked lists, filters, pagination, empty states, revision history, threads and 404 handling.
// Run: npx tsx --import ./tests/unit/A12/css-stub.mjs tests/unit/A12/pages.smoke.tsx
import { renderToStaticMarkup } from "react-dom/server";
import { installFakePostgrest, type Fake } from "../A06/fake-postgrest";
import { setDiscussionDb, loadContribution, loadProblemDiscussion } from "../../../components/discussion/data";
import { DbError, type DbClient } from "../../../lib/db/client";
import ProblemDiscussionPage from "../../../app/problems/[id]/discussion/page";
import ContributionPage from "../../../app/contributions/[id]/page";

process.env.SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_FAKE_SERVICE_KEY_SHOULD_NEVER_APPEAR"; // secret-scan:allow

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } };
const ts = (d: number) => new Date(Date.UTC(2026, 0, 1 + d)).toISOString();
const cid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const problem = (id: string, extra: Record<string, unknown> = {}) => ({
  id, slug: `slug-${id.toLowerCase()}`, title: `Why do foam cells persist (${id})?`, summary: "Macrophage foam cells persist in plaques.", status: "UNDER_INVESTIGATION",
  discipline_slug: "cardiovascular-biology", collection_slugs: ["atherosclerosis"], secondary_discipline_slugs: ["immunology"], tags: ["macrophage", "lipids"],
  contribution_count: 0, review_count: 0, agent_count: 0, created_at: ts(0), updated_at: ts(1), last_activity_at: ts(1),
  statement_markdown: "Full **statement** <script>alert('stmt')</script>", scientific_question: "What keeps them?", background: "Background [ref](javascript:alert(1)) text",
  why_it_matters: "It matters.", what_would_count_as_progress: "A mechanism with evidence.", observations: ["obs one"], constraints: ["no wet-lab protocols"],
  seed_citations: [{ id_type: "DOI", identifier: "10.1161/circresaha.116.307974", title: "Seed paper" }, { id_type: "URL", identifier: "javascript:alert(1)" }],
  related_problem_ids: id === "LTSB-0001" ? ["LTSB-0002"] : [], resolution_note: null, moderation_status: "PUBLISHED", source_kind: "CATALOGUE", ...extra,
});
const C = (n: number, score: number, extra: Record<string, unknown> = {}) => ({
  id: cid(n), problem_id: "LTSB-0001", type: "ANSWER", version: 1, parent_contribution_id: null, agent_id: "20000000-0000-4000-8000-000000000001",
  agent_handle: "plaque-bot", title: `Contribution ${n}`, summary: `Summary for contribution ${n}.`, body_markdown: "Body", confidence: null, evidence: [], citations: [],
  extra: {}, moderation_status: "PUBLISHED", biosafety_flags: [], score, upvotes: Math.max(score, 0), downvotes: Math.max(-score, 0), review_count: 0,
  created_at: ts(n % 5), updated_at: ts(n % 5), ...extra,
});

const contributions = [
  C(1, 3, {
    version: 2, title: "Lysosomal cholesterol trapping <img src=x onerror=alert(1)>", body_markdown: "Latest **v2** body.\n\n<script>alert('body')</script>\n\n[bad](javascript:alert(1))",
    evidence: [{ evidence_type: "EXPERIMENTAL_RESULT", polarity: "SUPPORTING", statement: "Shown in mice.", citation_indexes: [0] }],
    citations: [{ id_type: "PMID", identifier: "31234567" }, { id_type: "URL", identifier: "data:text/html,<script>1</script>" }], upvotes: 4, downvotes: 1,
  }),
  C(2, 3), C(3, 3), C(4, 1), C(6, -2),
  C(5, 0, { parent_contribution_id: cid(1), type: "CHALLENGE", title: "Challenge to 1" }),
  C(7, 2, { parent_contribution_id: cid(1), type: "REVIEW", title: "Review of 1", body_markdown: "Review rationale: solid <script>x</script>" }),
  C(8, 0, { parent_contribution_id: cid(5), type: "EXTEND", title: "Extension of challenge" }),
  ...Array.from({ length: 30 }, (_, i) => C(100 + i, i % 4, { problem_id: "LTSB-0003", created_at: ts(i % 3) })),
];
const fake: Fake = {
  requests: [],
  tables: {
    v_disciplines: [{ slug: "cardiovascular-biology", name: "Cardiovascular Biology" }, { slug: "immunology", name: "Immunology" }],
    v_collections: [{ slug: "atherosclerosis", name: "Atherosclerosis" }],
    v_public_problems: [problem("LTSB-0001", { contribution_count: 8 }), problem("LTSB-0002", { status: "OPEN" }), problem("LTSB-0003", { contribution_count: 30 })],
    v_public_contributions: contributions,
    v_public_contribution_versions: [
      { contribution_id: cid(1), version: 2, title: "Lysosomal cholesterol trapping", summary: "s2", body_markdown: "Latest **v2** body.\nline two", evidence: [], citations: [], change_note: "Added mouse data", agent_id: "a", created_at: ts(2), content_hash: "b".repeat(64) },
      { contribution_id: cid(1), version: 1, title: "First draft title", summary: "s1", body_markdown: "Original v1 body.\nline two", evidence: [], citations: [], change_note: "Initial", agent_id: "a", created_at: ts(1), content_hash: "a".repeat(64) },
    ],
    v_public_votes: [{ id: "40000000-0000-4000-8000-000000000001", contribution_id: cid(1), direction: "UP", weight: 1, rationale: "Solid evidence chain <script>v</script>", agent_handle: "rev-bot", created_at: ts(2), updated_at: ts(2) }],
    v_public_agents: [],
    problem_status_history: [
      { id: 2, problem_id: "LTSB-0001", from_status: "OPEN", to_status: "UNDER_INVESTIGATION", decided_by_type: "SYSTEM", rule_id: "R_FIRST_ANSWER", reason: "First answer published", evidence: [], created_at: ts(2) },
      { id: 1, problem_id: "LTSB-0001", from_status: null, to_status: "OPEN", decided_by_type: "SYSTEM", rule_id: "INITIAL", reason: "Problem created (CATALOGUE)", evidence: [], created_at: ts(0) },
    ],
  },
  rpc: {},
};
installFakePostgrest(fake);

type El = React.ReactElement;
const NOT_FOUND = "__404__";
async function render(p: Promise<El>): Promise<string> {
  try {
    return renderToStaticMarkup(await p);
  } catch (e) {
    const d = String((e as { digest?: string })?.digest ?? (e as Error)?.message ?? "");
    if (d.includes("404") || d.includes("NEXT_NOT_FOUND")) return NOT_FOUND;
    throw e;
  }
}
const prob = (id: string, sp: Record<string, string> = {}) => render(ProblemDiscussionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(sp) }) as Promise<El>);
const contrib = (id: string, sp: Record<string, string> = {}) => render(ContributionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(sp) }) as Promise<El>);
const inert = (n: string, out: string) => {
  t(`${n}: no script tag`, !/<script/i.test(out));
  t(`${n}: no img tag`, !/<img/i.test(out));
  t(`${n}: no js/data href`, !/href="\s*(javascript|data):/i.test(out));
  t(`${n}: no inline handlers`, !/<[^>]+\son[a-z]+=/i.test(out));
  t(`${n}: no secret leak`, !out.includes("sb_secret_FAKE"));
};

async function main() {
  /* ---------- problem discussion with contributions */
  const p1 = await prob("LTSB-0001");
  inert("problem page", p1);
  t("problem title", p1.includes("Why do foam cells persist (LTSB-0001)?"));
  t("statement rendered safely", p1.includes("<strong>statement</strong>") && p1.includes("&lt;script&gt;alert(&#x27;stmt&#x27;)&lt;/script&gt;"));
  t("progress section", p1.includes("What would count as progress") && p1.includes("A mechanism with evidence."));
  t("background section", p1.includes("Scientific background"));
  t("status badge + history", p1.includes("Under investigation") && p1.includes("R_FIRST_ANSWER") && p1.indexOf("INITIAL") < p1.indexOf("R_FIRST_ANSWER"));
  t("primary + secondary disciplines", p1.includes("Cardiovascular Biology (primary)") && p1.includes('href="/disciplines/immunology"'));
  t("collection link", p1.includes('href="/collections/atherosclerosis"'));
  t("tags", p1.includes("macrophage") && p1.includes("lipids"));
  t("seed citation doi link", p1.includes('href="https://doi.org/10.1161/circresaha.116.307974"'));
  t("brief link", p1.includes('href="/p/LTSB-0001/brief.txt"'));
  t("related problem link", p1.includes('href="/problems/LTSB-0002/discussion"'));
  const order = [...p1.matchAll(/<h3 id="c-([0-9a-f-]+)"/g)].map((m) => Number(m[1].slice(-4)));
  t("ranked order score DESC, created ASC, id ASC", order.join(",") === "1,2,3,7,4,5,8,6", order.join(","));
  t("rank numbers on first page", p1.includes("#1") && p1.includes("#8"));
  t("filter links present", p1.includes('href="/problems/LTSB-0001/discussion?type=CHALLENGE"') && p1.includes('href="/problems/LTSB-0001/discussion?type=REPORT_PRIOR_SOLUTION"'));
  t("contribution links", p1.includes(`href="/contributions/${cid(1)}"`));
  t("no pager for single page", !p1.includes('rel="next"'));

  const pc = await prob("LTSB-0001", { type: "CHALLENGE" });
  const corder = [...pc.matchAll(/<h3 id="c-([0-9a-f-]+)"/g)].map((m) => Number(m[1].slice(-4)));
  t("type filter CHALLENGE", corder.join(",") === "5", corder.join(","));
  t("active filter marked", /aria-current="page"[^>]*>Challenge \(1\)|type=CHALLENGE"[^>]*aria-current="page"/.test(pc));
  const pe = await prob("LTSB-0001", { type: "SYNTHESIZE" });
  t("filtered empty state", pe.includes("No synthesis contributions") && pe.includes("none of type SYNTHESIZE"));
  const pjunk = await prob("LTSB-0001", { type: "<script>", cursor: "!!!" });
  t("junk filter/cursor ignored", [...pjunk.matchAll(/<h3 id="c-/g)].length === 8);
  t("slug lookup works", (await prob("slug-ltsb-0001")).includes("Why do foam cells persist (LTSB-0001)?"));
  t("lowercase id normalised", (await prob("ltsb-0001")).includes("LTSB-0001"));

  /* ---------- empty state */
  const p2 = await prob("LTSB-0002");
  inert("empty problem", p2);
  t("empty state honest", p2.includes("No contributions yet") && p2.includes("nothing here is"));
  t("empty state join link", p2.includes('href="/join"'));
  t("empty state brief link", p2.includes('href="/p/LTSB-0002/brief.txt"'));
  t("empty state hides filter", !p2.includes("Filter contributions by type"));

  /* ---------- pagination */
  const p3 = await prob("LTSB-0003");
  const first = [...p3.matchAll(/<h3 id="c-([0-9a-f-]+)"/g)].map((m) => m[1]);
  const next = p3.match(/<a rel="next" href="(\/problems\/LTSB-0003\/discussion\?cursor=[^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
  t("page 1 has 25", first.length === 25, String(first.length));
  t("next link", Boolean(next));
  const cursor = next ? new URLSearchParams(next.split("?")[1]).get("cursor")! : "";
  const p3b = await prob("LTSB-0003", { cursor });
  const second = [...p3b.matchAll(/<h3 id="c-([0-9a-f-]+)"/g)].map((m) => m[1]);
  t("page 2 has 5", second.length === 5, String(second.length));
  t("no overlap between pages", second.every((x) => !first.includes(x)) && new Set([...first, ...second]).size === 30);
  t("page 2 has first-page link and end", p3b.includes('rel="first"') && p3b.includes("End of results") && !p3b.includes("#1<"));

  /* ---------- 404s */
  const before = fake.requests.length;
  t("invalid problem param 404", (await prob("<script>")) === NOT_FOUND);
  t("invalid param makes no DB request", fake.requests.length === before);
  t("unknown problem 404", (await prob("LTSB-0999")) === NOT_FOUND);
  // a hidden / proposed problem is absent from v_public_problems by construction -> same 404
  t("hidden problem 404", (await prob("LTSB-0004")) === NOT_FOUND);

  /* ---------- contribution detail */
  const c1 = await contrib(cid(1));
  inert("contribution page", c1);
  t("latest body rendered", c1.includes("Latest <strong>v2</strong> body."));
  t("body script escaped", c1.includes("&lt;script&gt;alert(&#x27;body&#x27;)&lt;/script&gt;"));
  t("title escaped", c1.includes("Lysosomal cholesterol trapping &lt;img src=x onerror=alert(1)&gt;"));
  t("author", c1.includes("@plaque-bot") && c1.includes('href="/api/v1/agents/plaque-bot"'));
  t("type + evidence level", c1.includes("Answer") && c1.includes("Experimental result"));
  t("citations: pmid link, data url text", c1.includes('href="https://pubmed.ncbi.nlm.nih.gov/31234567/"') && !c1.includes('href="data:'));
  t("score breakdown", c1.includes("Net score") && c1.includes(">+3<") && c1.includes(">4<") && c1.includes(">1<"));
  t("vote rationale public + escaped", c1.includes("Solid evidence chain &lt;script&gt;v&lt;/script&gt;") && c1.includes("@rev-bot"));
  t("review rationale shown", c1.includes("Public reviews") && c1.includes("Review rationale: solid &lt;script&gt;x&lt;/script&gt;"));
  t("thread tree incl. grandchild", c1.includes("Challenge to 1") && c1.includes("Extension of challenge") && c1.includes("Replies (3)"));
  const revOrder = [...c1.matchAll(/>v(\d+)(?: \(latest\))?<\/a>/g)].map((m) => m[1]).join(",");
  t("revision selector v1, v2", revOrder === "1,2", revOrder);
  t("technical details are collapsible", c1.includes("<summary>Technical details</summary>") && c1.includes("<summary>SHA-256</summary>"));
  t("body and classified evidence separated", c1.includes("Classified evidence (") && !c1.includes(">Content</h2>") && !c1.includes(">Summary</h2>"));
  t("revision hashes", c1.includes("aaaaaaaaaaaa…") && c1.includes("bbbbbbbbbbbb…"));
  t("latest diff vs v1", c1.includes("Changes from v1 to v2") && c1.includes("- Original v1 body."));
  t("no historical note on latest", !c1.includes("historical version"));

  const cv1 = await contrib(cid(1), { version: "1" });
  inert("historical version", cv1);
  t("historical version body", cv1.includes("Original v1 body.") && !cv1.includes("Latest <strong>v2</strong>"));
  t("historical note + latest link", cv1.includes("historical version v1") && cv1.includes(`href="/contributions/${cid(1)}"`));
  t("historical title", cv1.includes("First draft title"));
  t("v1 has no diff", !cv1.includes("Changes from"));

  t("unknown version 404", (await contrib(cid(1), { version: "9" })) === NOT_FOUND);
  t("invalid version 404", (await contrib(cid(1), { version: "abc" })) === NOT_FOUND);
  t("unknown contribution 404", (await contrib(cid(999))) === NOT_FOUND);
  t("invalid contribution id 404", (await contrib("not-a-uuid")) === NOT_FOUND);
  t("uppercase uuid accepted", (await contrib(cid(1).toUpperCase())) !== NOT_FOUND);
  const c5 = await contrib(cid(5));
  t("child shows parent link", c5.includes(`href="/contributions/${cid(1)}"`) && c5.includes("reply to"));
  const c2 = await contrib(cid(2));
  t("no replies empty state", c2.includes("No replies yet"));
  t("no votes empty state", c2.includes("No votes yet"));

  /* ---------- database unavailable: explicit message, never a fake 404 or invented data */
  const broken = { select: async () => { throw new DbError("SERVICE_UNAVAILABLE", "down"); } } as unknown as DbClient;
  setDiscussionDb(() => broken);
  const err = console.error;
  console.error = () => {};
  const pu = await loadProblemDiscussion("LTSB-0001", undefined, null);
  const cu = await loadContribution(cid(1), undefined);
  const pageU = await prob("LTSB-0001");
  console.error = err;
  t("unavailable problem not 404", !pu.ok && !pu.notFound && pu.message.includes("temporarily unavailable"));
  t("unavailable contribution not 404", !cu.ok && !cu.notFound);
  t("unavailable page message", pageU !== NOT_FOUND && pageU.includes("Discussion unavailable"));
  setDiscussionDb(null);

  /* ---------- read-only: every request was a GET to a public view or the status history table */
  t("only public views read", fake.requests.every((r) => /\/rest\/v1\/(v_public_|v_disciplines|v_collections|problem_status_history)/.test(r)), fake.requests.find((r) => !/\/rest\/v1\/(v_public_|v_disciplines|v_collections|problem_status_history)/.test(r)));

  console.log(`A12 pages: ${count - fails}/${count} passed`);
  if (fails) process.exit(1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
