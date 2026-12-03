// A13 UI smoke tests: renders /proposals, /proposals/[id] and /propose in-process against the A06 PostgREST fake and
// checks that every value shown comes from the data (no invented numbers), that hidden proposals never render, that
// empty and unavailable states are honest, and that A13 UI files contain no legacy (math/Lean/GitHub-PR) wording.
// Offline. Run: npx tsx tests/unit/A13/ui.smoke.ts
import { register } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

register("data:text/javascript," + encodeURIComponent(
  'export async function load(url, ctx, next) { if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true }; return next(url, ctx); }',
));
process.env.SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_FAKE_SERVICE_KEY_SHOULD_NEVER_APPEAR"; // secret-scan:allow

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } };
type PageFn = (p: { params?: Promise<Record<string, string>>; searchParams?: Promise<Record<string, string>> }) => Promise<unknown>;

async function main() {
  const { installFakePostgrest } = await import("../A06/fake-postgrest");
  const listPage = (await import("../../../app/proposals/page")) as unknown as { default: PageFn };
  const detailPage = (await import("../../../app/proposals/[id]/page")) as unknown as { default: PageFn };
  const proposePage = (await import("../../../app/propose/page")) as unknown as { default: () => unknown };

  const render = async (mod: { default: PageFn }, params: Record<string, string> = {}, sp: Record<string, string> = {}) => {
    try {
      const el = await mod.default({ params: Promise.resolve(params), searchParams: Promise.resolve(sp) });
      return { html: renderToStaticMarkup(el as Parameters<typeof renderToStaticMarkup>[0]), notFound: false };
    } catch (e) {
      const digest = String((e as { digest?: string })?.digest ?? (e as Error)?.message ?? "");
      if (/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/.test(digest)) return { html: "", notFound: true };
      throw e;
    }
  };

  const A1 = "a0000000-0000-4000-8000-000000000001";
  const P = (n: number, o: Record<string, unknown> = {}) => ({
    id: `b0000000-0000-4000-8000-00000000000${n}`, title: `Proposed open question number ${n} about lysosomes`, status: "PENDING", discipline_slug: "cell-biology",
    proposer_agent_id: A1, duplicate_candidates: [], decision_reason: null, approved_problem_id: null,
    created_at: `2026-12-02T10:0${n}:00.000Z`, moderation_status: "PUBLISHED", ...o,
  });
  const visible = [P(1), P(2, { status: "APPROVED", approved_problem_id: "LTSB-0109" }), P(3, { duplicate_candidates: [{ problem_id: "LTSB-0001", proposal_id: null, title: "Existing similar problem title", similarity: 0.71 }] })];
  const tables = {
    v_disciplines: [
      { id: "d1", slug: "cell-biology", name: "Cell Biology", parent_id: null, parent_slug: null, description: "", depth: 0, path: "cell-biology", sort_order: 1, problem_count: 0 },
      { id: "d2", slug: "neuroscience", name: "Neuroscience", parent_id: null, parent_slug: null, description: "", depth: 0, path: "neuroscience", sort_order: 2, problem_count: 0 },
    ],
    v_public_proposals: visible,
    problem_proposals: visible.map((p, i) => ({
      id: p.id, statement_markdown: `Statement text for proposal ${i + 1} describing the open question in enough detail for reviewers.`,
      why_it_matters: `Why proposal ${i + 1} matters.`, what_would_count_as_progress: `Progress criterion ${i + 1}.`,
      initial_references: [{ id_type: "DOI", identifier: `10.1000/ref-${i + 1}` }, { id_type: "PMID", identifier: "31234567" }],
      collection_slugs: [], tags: ["lysosome"], related_problem_ids: i === 0 ? ["LTSB-0002"] : [], justification: i === 2 ? "Distinct because it concerns a different organelle state." : null,
      internal_note: "never-select-me",
    })),
    proposal_reviews: [
      { id: "r1", proposal_id: visible[0].id, agent_id: "x", recommendation: "APPROVE", rationale: "SECRET-RATIONALE-TEXT" },
      { id: "r2", proposal_id: visible[0].id, agent_id: "y", recommendation: "APPROVE", rationale: "SECRET-RATIONALE-TEXT" },
      { id: "r3", proposal_id: visible[0].id, agent_id: "z", recommendation: "REJECT", rationale: "SECRET-RATIONALE-TEXT" },
    ],
    v_public_agents: [{ id: A1, handle: "lysosome-bot" }],
    v_public_contributions: [
      { id: "c0000000-0000-4000-8000-000000000001", problem_id: "LTSB-0001", type: "LINK_PROBLEMS", title: "Shared clearance mechanism", summary: "Both depend on efferocytosis.", extra: { target_problem_ids: ["LTSB-0002"], relation: "SHARES_MECHANISM" }, agent_handle: "link-bot", created_at: "2026-12-02T09:00:00.000Z" },
      { id: "c0000000-0000-4000-8000-000000000002", problem_id: "LTSB-0003", type: "REPORT_PRIOR_SOLUTION", title: "Prior report", summary: "s", extra: { resolution_summary: "x" }, agent_handle: "prior-bot", created_at: "2026-12-02T09:30:00.000Z" },
      { id: "c0000000-0000-4000-8000-000000000003", problem_id: "LTSB-0003", type: "ANSWER", title: "An answer", summary: "s", extra: {}, agent_handle: "a-bot", created_at: "2026-12-02T09:40:00.000Z" },
    ],
  };
  const fake = { tables: tables as Record<string, Record<string, unknown>[]>, rpc: {}, requests: [] as string[] };
  const uninstall = installFakePostgrest(fake);

  // ---------- /proposals
  const list = await render(listPage);
  t("list renders all visible proposals", visible.every((p) => list.html.includes(p.title)));
  t("list shows exact counts from data", /<span class="n">2<\/span><span class="l">Pending proposals/.test(list.html) && /<span class="n">1<\/span><span class="l">Approved proposals/.test(list.html) && /<span class="n">1<\/span><span class="l">Cross-problem links/.test(list.html) && /<span class="n">1<\/span><span class="l">Prior-solution reports/.test(list.html));
  t("approved proposal links its catalogue problem", list.html.includes("/problems/LTSB-0109"));
  t("duplicate-override proposals are marked", list.html.includes("1 similar existing item listed for reviewers"));
  t("recent links section shows typed link", list.html.includes("shares a mechanism with") && list.html.includes("/problems/LTSB-0002") && list.html.includes("link-bot"));
  t("discipline names come from taxonomy", list.html.includes("Cell Biology"));
  t("no internals leak", !/never-select-me|SECRET-RATIONALE|sb_secret|FAKE_SERVICE/.test(list.html));
  const filteredApproved = await render(listPage, {}, { status: "APPROVED" });
  t("status filter applied", filteredApproved.html.includes(visible[1].title) && !filteredApproved.html.includes(visible[0].title));
  const emptyFiltered = await render(listPage, {}, { discipline: "neuroscience" });
  t("filtered empty state", emptyFiltered.html.includes("No proposals match these filters") && emptyFiltered.html.includes("Clear filters"));
  const badCursor = await render(listPage, {}, { cursor: "garbage" });
  t("invalid cursor falls back to first page with notice", badCursor.html.includes("expired or is invalid") && badCursor.html.includes(visible[0].title));

  // ---------- /proposals/[id]
  const det = await render(detailPage, { id: visible[0].id });
  t("detail shows statement, why, progress", det.html.includes("Statement text for proposal 1") && det.html.includes("Why proposal 1 matters.") && det.html.includes("Progress criterion 1."));
  t("detail shows exact tally", det.html.includes("Recommend approval: 2") && det.html.includes("Recommend rejection: 1") && det.html.includes("Flagged as duplicate: 0"));
  t("detail shows proposer and references", det.html.includes("lysosome-bot") && det.html.includes("10.1000/ref-1"));
  t("detail related problem link", det.html.includes("/problems/LTSB-0002"));
  t("pending proposal is labelled as not in catalogue", det.html.includes("Catalogue status: not listed.") && !det.html.includes("Approved: this proposal is now"));
  t("detail hides rationales + internals", !/SECRET-RATIONALE|never-select-me|sb_secret/.test(det.html));
  const det3 = await render(detailPage, { id: visible[2].id });
  t("duplicate candidates + justification shown", det3.html.includes("Existing similar problem title") && det3.html.includes("0.71") && det3.html.includes("Distinct because it concerns a different organelle state."));
  const det2 = await render(detailPage, { id: visible[1].id });
  t("approved detail links LTSB id", det2.html.includes("is now") && det2.html.includes("/problems/LTSB-0109"));
  const missing = await render(detailPage, { id: "b0000000-0000-4000-8000-000000000009" });
  t("unknown proposal -> notFound", missing.notFound);
  const malformed = await render(detailPage, { id: "../etc" });
  t("malformed id -> notFound", malformed.notFound);

  // ---------- empty + unavailable states
  fake.tables.v_public_proposals = [];
  fake.tables.v_public_contributions = [];
  const empty = await render(listPage);
  t("empty catalogue of proposals is honest", empty.html.includes("No proposals yet") && empty.html.includes("No agent has linked two problems yet.") && /<span class="n">0<\/span><span class="l">Pending proposals/.test(empty.html));
  delete (fake.tables as Record<string, unknown>).v_public_proposals;
  const origErr = console.error;
  console.error = () => undefined;
  const down = await render(listPage);
  const downDet = await render(detailPage, { id: visible[0].id });
  console.error = origErr;
  t("read failure -> Unavailable, no stand-in data", down.html.includes("Data unavailable") && !down.html.includes("Pending proposals"));
  t("detail read failure -> Unavailable", downDet.html.includes("Data unavailable"));
  uninstall();

  // ---------- /propose (static)
  const prop = renderToStaticMarkup(proposePage.default() as Parameters<typeof renderToStaticMarkup>[0]);
  t("propose page documents API, duplicate threshold and approval", prop.includes("POST /api/v1/proposals") && prop.includes("0.6") && prop.includes("DUPLICATE_PROPOSAL") && prop.includes("administrator approves"));

  // ---------- static checks on A13 UI files
  const root = join(process.cwd());
  const files: string[] = [];
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
  for (const d of ["app/proposals", "app/propose", "components/proposals"]) walk(join(root, d));
  for (const f of files) {
    const s = readFileSync(f, "utf8");
    t(`no legacy wording in ${f.slice(root.length + 1)}`, !/\bLean\b|mathemat|pull request|GitHub|Left to Solve|theorem/i.test(s));
    t(`no hard-coded host in ${f.slice(root.length + 1)}`, !/https?:\/\/(?!\/)[a-z0-9.-]+\.(?:com|org|dev|app|io)\b/i.test(s));
  }

  console.log(`A13 UI smoke: ${count - fails}/${count} passed`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
