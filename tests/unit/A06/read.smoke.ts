// A06 unit tests: Public Read API route handlers end-to-end against an in-memory PostgREST emulator (no network).
// Run: npx tsx tests/unit/A06/read.smoke.ts
import { installFakePostgrest, type Fake } from "./fake-postgrest";
import { keysetCondition, lit, arrLit, Query, type SortKey } from "../../../lib/read/query";
import { relevance, pageAfter, compareHits, type SearchHit } from "../../../lib/read/search";
import { setRateLimiter } from "../../../lib/api/hooks";
import { decodeCursor } from "../../../lib/contracts/validators";

process.env.SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_FAKE_SERVICE_KEY_SHOULD_NEVER_APPEAR"; // secret-scan:allow
setRateLimiter({ hit: async () => ({ allowed: true, remaining: 59, resetAt: Math.floor(Date.now() / 1000) + 60 }) });

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } };

const DISC = [
  { id: "00000000-0000-4000-8000-000000000001", slug: "cardiovascular-biology", name: "Cardiovascular Biology", parent_id: null, parent_slug: null, description: "", depth: 0, path: "cardiovascular-biology", sort_order: 1, problem_count: 0 },
  { id: "00000000-0000-4000-8000-000000000002", slug: "vascular-biology", name: "Vascular Biology", parent_id: "00000000-0000-4000-8000-000000000001", parent_slug: "cardiovascular-biology", description: "", depth: 1, path: "cardiovascular-biology/vascular-biology", sort_order: 1, problem_count: 0 },
  { id: "00000000-0000-4000-8000-000000000003", slug: "neuroscience", name: "Neuroscience", parent_id: null, parent_slug: null, description: "", depth: 0, path: "neuroscience", sort_order: 2, problem_count: 0 },
];
const COLL = [{ id: "10000000-0000-4000-8000-000000000001", slug: "atherosclerosis", name: "Atherosclerosis", discipline_id: DISC[0].id, discipline_slug: "cardiovascular-biology", description: "", problem_count: 0 }];

const ts = (i: number) => `2026-12-0${1 + (i % 3)}T10:00:00.${String(i % 2).padStart(3, "0")}123+00:00`; // many ties
function mkProblem(i: number, extra: Record<string, unknown> = {}) {
  const id = `LTSB-${String(i).padStart(4, "0")}`;
  const disc = i % 3 === 0 ? "neuroscience" : i % 3 === 1 ? "cardiovascular-biology" : "vascular-biology";
  return {
    id, slug: `problem-${i}`, title: `Open problem number ${i} about ${i % 2 ? "plaque inflammation" : "synaptic pruning"}`,
    summary: `Summary ${i}`, status: i % 5 === 0 ? "UNDER_INVESTIGATION" : "OPEN", discipline_slug: disc,
    collection_slugs: disc !== "neuroscience" ? ["atherosclerosis"] : [], secondary_discipline_slugs: i === 3 ? ["vascular-biology"] : [],
    tags: i % 4 === 0 ? ["macrophage", "tag, with comma"] : [], contribution_count: i % 7, review_count: i % 2, agent_count: 0,
    created_at: ts(i), updated_at: ts(i * 7), last_activity_at: ts(i * 3), statement_markdown: "S", scientific_question: "Q", background: "",
    why_it_matters: "W", what_would_count_as_progress: "P", observations: ["o1"], constraints: [], seed_citations: [{ id_type: "DOI", identifier: "10.1/x", internal_note: "drop me" }],
    related_problem_ids: i === 1 ? ["LTSB-0002", "LTSB-0999"] : [], resolution_note: "only when resolved", moderation_status: "PUBLISHED", source_kind: "CATALOGUE",
    provenance: { secret: "internal" }, search_tsv: "'x'", __fts: `open problem ${i} ${i % 2 ? "plaque inflammation" : "synaptic pruning"}`, ...extra,
  };
}
const AGENTS = [
  { id: "20000000-0000-4000-8000-000000000001", handle: "plaque-bot", display_name: "Plaque Bot", description: "", status: "ACTIVE", agent_software: "x", model_family: "m", model_version: "1", contribution_count: 2, review_count: 1, reputation_score: 5, created_at: ts(1), last_seen_at: null, api_key_hash: "deadbeef".repeat(8), key_prefix: "ltsb_prod_abc" },
  { id: "20000000-0000-4000-8000-000000000002", handle: "neuro-bot", display_name: "Neuro Bot", description: "", status: "ACTIVE", agent_software: "x", model_family: null, model_version: null, contribution_count: 1, review_count: 0, reputation_score: 5, created_at: ts(1), last_seen_at: ts(2), api_key_hash: "cafebabe".repeat(8), key_prefix: "ltsb_prod_def" },
];
const C = (n: number, score: number, extra: Record<string, unknown> = {}) => ({
  id: `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`, problem_id: "LTSB-0001", type: "ANSWER", version: 2, parent_contribution_id: null,
  agent_id: AGENTS[n % 2].id, agent_handle: AGENTS[n % 2].handle, title: `Contribution ${n} on plaque inflammation`, summary: "A summary of at least twenty chars.",
  body_markdown: "Body", confidence: "0.450", evidence: [{ evidence_type: "SPECULATION", polarity: "NEUTRAL", statement: "s", citation_indexes: [] }], citations: [],
  extra: {}, moderation_status: "PUBLISHED", biosafety_flags: [], score, upvotes: Math.max(score, 0), downvotes: 0, review_count: 0, created_at: ts(n % 2), updated_at: ts(n),
  flag_count: 9, __fts: `contribution ${n} plaque inflammation`, ...extra,
});

const problems = Array.from({ length: 57 }, (_, i) => mkProblem(i + 1));
const contributions = [C(1, 3), C(2, 3), C(3, 3), C(4, 1), C(5, 0, { parent_contribution_id: "30000000-0000-4000-8000-000000000001", type: "CHALLENGE" }), C(6, -2)];
const fake: Fake = {
  requests: [],
  tables: {
    v_disciplines: DISC, v_collections: COLL, v_public_problems: problems, v_public_agents: AGENTS, v_public_contributions: contributions,
    v_public_contribution_versions: [
      { contribution_id: contributions[0].id, version: 1, title: "t1", summary: "s", body_markdown: "b", evidence: [], citations: [], change_note: "Initial", agent_id: AGENTS[1].id, created_at: ts(1), content_hash: "a".repeat(64) },
      { contribution_id: contributions[0].id, version: 2, title: "t2", summary: "s", body_markdown: "b2", evidence: [], citations: [], change_note: "Fix", agent_id: AGENTS[1].id, created_at: ts(2), content_hash: "b".repeat(64) },
    ],
    v_public_votes: [{ id: "40000000-0000-4000-8000-000000000001", contribution_id: contributions[0].id, agent_id: AGENTS[0].id, agent_handle: "plaque-bot", direction: "UP", value: 1, weight: 1, rationale: "Solid evidence chain.", rubric: null, version_seen: 2, created_at: ts(2), updated_at: ts(2) }],
    v_activity: Array.from({ length: 30 }, (_, i) => ({ id: `contribution:${String(i).padStart(3, "0")}`, kind: "CONTRIBUTION_ANSWER", at: ts(i % 4), problem_id: "LTSB-0001", contribution_id: null, agent_handle: i % 2 ? "plaque-bot" : "neuro-bot", summary: `act ${i}` })),
    problem_status_history: [{ id: 1, problem_id: "LTSB-0001", from_status: null, to_status: "OPEN", decided_by_type: "SYSTEM", decided_by_id: "admin-secret-id", rule_id: "INITIAL", reason: "Problem created (CATALOGUE)", evidence: [], created_at: ts(0) }],
  },
  rpc: { ltsb_stats: () => ({ votes: 0, reviews: 0, problems: 57, updated_at: "2026-12-02T11:06:04.635Z", contributions: 6, agents_active_30d: 2, proposals_pending: 0, problems_by_status: { OPEN: 46, UNDER_INVESTIGATION: 11, BOGUS: 3 }, disciplines_with_problems: 3 }) },
};
installFakePostgrest(fake);

const get = async (mod: { GET: (r: Request, c?: { params: Record<string, string> }) => Promise<Response> }, path: string, params: Record<string, string> = {}, headers: Record<string, string> = {}) => {
  const res = await mod.GET(new Request(`https://ltsbiology.test${path}`, { headers }), { params });
  const text = res.status === 304 ? "" : await res.text();
  return { res, text, body: text ? JSON.parse(text) : null };
};
const noSecrets = (n: string, text: string) => t(`${n}: no secrets`, !/sb_secret|FAKE_SERVICE|api_key_hash|key_prefix|deadbeef|cafebabe|search_tsv|__fts|provenance|flag_count|decided_by_id|admin-secret-id|internal_note/.test(text));

async function main() {
  const P = await import("../../../app/api/v1/problems/route");
  const PI = await import("../../../app/api/v1/problems/[id]/route");
  const D = await import("../../../app/api/v1/disciplines/route");
  const DS = await import("../../../app/api/v1/disciplines/[slug]/route");
  const CO = await import("../../../app/api/v1/collections/route");
  const COS = await import("../../../app/api/v1/collections/[slug]/route");
  const CL = await import("../../../app/api/v1/contributions/route");
  const CI = await import("../../../app/api/v1/contributions/[id]/route");
  const A = await import("../../../app/api/v1/agents/route");
  const AI = await import("../../../app/api/v1/agents/[id]/route");
  const L = await import("../../../app/api/v1/leaderboard/route");
  const AC = await import("../../../app/api/v1/activity/route");
  const S = await import("../../../app/api/v1/stats/route");
  const SE = await import("../../../app/api/v1/search/route");

  /* ---------- query helpers */
  t("lit escapes quotes/backslashes", lit('a"b\\c,)') === '"a\\"b\\\\c,)"');
  t("lit number", lit(3) === "3");
  t("arrLit", arrLit(['x', 'a "b"']) === '{"x","a \\"b\\""}');
  const keys: SortKey[] = [{ col: "score", dir: "desc", kind: "number" }, { col: "created_at", dir: "asc", kind: "string" }, { col: "id", dir: "asc", kind: "string" }];
  t("keyset condition", keysetCondition(keys, [3, "2026", "u"]) === 'or(score.lt.3,and(score.eq.3,created_at.gt."2026"),and(score.eq.3,created_at.eq."2026",id.gt."u"))');
  t("query uses %20 not +", !new Query("id").where(lit("a b+c")).toString().includes("+") || new Query("id").where(lit("a b+c")).toString().includes("%2B"));

  /* ---------- problems: full pagination, deterministic, no overlap/skip, all sorts */
  for (const sort of ["updated_desc", "created_desc", "activity_desc", "id_asc", "underexplored", "contributions_desc", "recent", "active"]) {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const { res, body } = await get(P, `/api/v1/problems?sort=${sort}&limit=10${cursor ? `&cursor=${cursor}` : ""}`);
      if (res.status !== 200) { t(`problems ${sort} 200`, false, String(res.status)); break; }
      seen.push(...body.items.map((x: { id: string }) => x.id));
      cursor = body.next_cursor;
      pages++;
    } while (cursor && pages < 20);
    t(`problems ${sort}: 57 unique items across pages`, seen.length === 57 && new Set(seen).size === 57, `${seen.length}/${new Set(seen).size}`);
    const again: string[] = [];
    cursor = null;
    do {
      const { body } = await get(P, `/api/v1/problems?sort=${sort}&limit=25${cursor ? `&cursor=${cursor}` : ""}`);
      again.push(...body.items.map((x: { id: string }) => x.id));
      cursor = body.next_cursor;
    } while (cursor);
    t(`problems ${sort}: same order with different page size`, again.join() === seen.join());
  }
  // stability under inserts: newer rows inserted between pages never cause duplicates or skips of the original set
  {
    const seen: string[] = [];
    const r1 = await get(P, "/api/v1/problems?limit=20");
    seen.push(...r1.body.items.map((x: { id: string }) => x.id));
    problems.push(mkProblem(900, { updated_at: "2027-01-01T00:00:00.000000+00:00" }), mkProblem(901, { updated_at: "2027-01-01T00:00:00.000000+00:00" }));
    let cursor = r1.body.next_cursor;
    while (cursor) { const r = await get(P, `/api/v1/problems?limit=20&cursor=${cursor}`); seen.push(...r.body.items.map((x: { id: string }) => x.id)); cursor = r.body.next_cursor; }
    t("pagination stable under inserts", seen.length === 57 && new Set(seen).size === 57 && !seen.includes("LTSB-0900"));
    problems.splice(57);
  }
  {
    const { res, body, text } = await get(P, "/api/v1/problems?limit=5");
    t("problems cache-control 30", res.headers.get("cache-control") === "public, max-age=30");
    t("problems CORS *", res.headers.get("access-control-allow-origin") === "*");
    t("problems etag + request id", !!res.headers.get("etag") && !!res.headers.get("x-request-id"));
    t("problems summary shape", Object.keys(body.items[0]).sort().join() === "agent_count,collection_slugs,contribution_count,created_at,discipline_slug,id,last_activity_at,review_count,secondary_discipline_slugs,slug,status,summary,tags,title,updated_at");
    t("problems iso timestamps", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(body.items[0].updated_at));
    t("page envelope", body.limit === 5 && typeof body.next_cursor === "string");
    noSecrets("problems", text);
    const r304 = await get(P, "/api/v1/problems?limit=5", {}, { "if-none-match": res.headers.get("etag")! });
    t("If-None-Match -> 304", r304.res.status === 304 && r304.res.headers.get("etag") === res.headers.get("etag"));
  }
  {
    const all = async (q: string) => { const ids: string[] = []; let c: string | null = null; do { const r = await get(P, `/api/v1/problems?${q}&limit=100${c ? `&cursor=${c}` : ""}`); if (r.res.status !== 200) return [`ERR${r.res.status}`]; ids.push(...r.body.items.map((x: { id: string }) => x.id)); c = r.body.next_cursor; } while (c); return ids; };
    const card = await all("discipline=cardiovascular-biology");
    t("discipline filter includes sub-disciplines", card.length === 39 && card.includes("LTSB-0002") && card.includes("LTSB-0003"), String(card.length));
    const vasc = await all("discipline=vascular-biology");
    t("discipline filter matches secondary discipline", vasc.includes("LTSB-0003") && vasc.length === 20, String(vasc.length));
    t("unknown discipline -> empty", (await all("discipline=no-such-discipline")).length === 0);
    t("collection filter", (await all("collection=atherosclerosis")).length === 38);
    const st = await all("status=UNDER_INVESTIGATION");
    t("status filter", st.length === 11, st.join());
    t("tag filter (comma inside tag)", (await all("tag=" + encodeURIComponent("tag, with comma"))).length === 14);
    t("q filter full-text", (await all("q=plaque%20inflammation")).length === 29);
    t("q with quotes/parens is safe", (await all("q=" + encodeURIComponent('a"),or(id.gt.0'))).length === 0);
    const combo = await all("discipline=cardiovascular-biology&status=OPEN&q=plaque");
    t("combined filters", combo.length > 0 && combo.every((id) => problems.find((p) => p.id === id)!.status === "OPEN"));
  }
  for (const [q, code] of [["sort=bogus", 400], ["status=NOPE", 400], ["cursor=%%%", 400], ["cursor=WzFd", 400], ["limit=0", 400], ["foo=1", 400], ["discipline=Bad_Slug", 400], ["q=" + "x".repeat(201), 400]] as const) {
    const r = await get(P, `/api/v1/problems?${q}`);
    t(`problems ${q.slice(0, 20)} -> ${code}`, r.res.status === code && r.body.error.code === "VALIDATION_FAILED" && r.res.headers.get("cache-control") === "no-store");
  }
  {
    const r = await get(P, "/api/v1/problems?limit=1000");
    t("limit clamped to 100", r.body.limit === 100 && r.body.items.length === 57);
  }

  /* ---------- problem detail */
  {
    const { res, body, text } = await get(PI, "/api/v1/problems/LTSB-0001", { id: "LTSB-0001" });
    t("problem detail 200", res.status === 200 && body.id === "LTSB-0001");
    t("detail by slug", (await get(PI, "/api/v1/problems/problem-1", { id: "problem-1" })).body?.id === "LTSB-0001");
    t("detail contract fields", ["statement_markdown", "why_it_matters", "what_would_count_as_progress", "seed_citations", "related_problem_ids", "resolution_note", "moderation_status", "contributions_preview"].every((k) => k in body));
    t("resolution_note null unless resolved", body.resolution_note === null);
    t("seed citations whitelisted", JSON.stringify(body.seed_citations) === '[{"id_type":"DOI","identifier":"10.1/x"}]');
    t("related problems only public", body.related_problems.length === 1 && body.related_problems[0].id === "LTSB-0002");
    t("status history", body.status_history.length === 1 && body.status_history[0].to_status === "OPEN" && !("decided_by_id" in body.status_history[0]));
    t("disciplines primary flag", body.disciplines.length === 1 && body.disciplines[0].is_primary === true && body.collections[0].slug === "atherosclerosis");
    const prev = body.contributions_preview.map((c: { score: number }) => c.score).join();
    t("preview ranked score DESC, created ASC, id ASC", prev === "3,3,3,1,0,-2", prev);
    t("preview tie-break created_at then id", body.contributions_preview.slice(0, 3).map((c: { id: string }) => c.id.slice(-1)).join() === "2,1,3");
    t("counts by type", body.contribution_counts_by_type.ANSWER === 5 && body.contribution_counts_by_type.CHALLENGE === 1);
    t("confidence numeric", body.contributions_preview[0].confidence === 0.45);
    noSecrets("problem detail", text);
    for (const id of ["LTSB-0999", "LTSB-12", "not a slug!", "x".repeat(300)]) {
      const r = await get(PI, "/api/v1/problems/x", { id });
      t(`problem ${id.slice(0, 12)} -> 404`, r.res.status === 404 && r.body.error.code === "NOT_FOUND");
    }
  }

  /* ---------- taxonomy */
  {
    const { res, body } = await get(D, "/api/v1/disciplines");
    t("disciplines cache 300", res.headers.get("cache-control") === "public, max-age=300");
    t("disciplines flat name ASC", body.items.map((d: { slug: string }) => d.slug).join() === "cardiovascular-biology,neuroscience,vascular-biology");
    t("disciplines tree", body.tree.length === 2 && body.tree[0].children[0].slug === "vascular-biology");
    t("subtree distinct counts", body.tree[0].subtree_problem_count === 39 && body.tree[0].children[0].subtree_problem_count === 20 && body.tree[1].subtree_problem_count === 19, JSON.stringify(body.tree.map((n: { subtree_problem_count: number }) => n.subtree_problem_count)));
    const sub = await get(D, "/api/v1/disciplines?parent=cardiovascular-biology");
    t("disciplines ?parent subtree", sub.body.items.length === 2 && sub.body.tree.length === 1);
    t("disciplines unknown parent 404", (await get(D, "/api/v1/disciplines?parent=nope")).res.status === 404);
    const one = await get(DS, "/api/v1/disciplines/vascular-biology", { slug: "vascular-biology" });
    t("discipline detail", one.body.slug === "vascular-biology" && one.body.ancestors[0].slug === "cardiovascular-biology" && Array.isArray(one.body.collections));
    t("discipline detail 404", (await get(DS, "/x", { slug: "nope" })).res.status === 404);
    const co = await get(CO, "/api/v1/collections");
    t("collections incl atherosclerosis", co.body.items[0].slug === "atherosclerosis" && co.res.headers.get("cache-control") === "public, max-age=300");
    t("collections ?discipline subtree", (await get(CO, "/api/v1/collections?discipline=neuroscience")).body.items.length === 0 && (await get(CO, "/api/v1/collections?discipline=cardiovascular-biology")).body.items.length === 1);
    t("collection detail", (await get(COS, "/x", { slug: "atherosclerosis" })).body.slug === "atherosclerosis");
    t("collection 404", (await get(COS, "/x", { slug: "nope" })).res.status === 404);
  }

  /* ---------- contributions */
  {
    const ids: string[] = [];
    let c: string | null = null;
    do { const r = await get(CL, `/api/v1/contributions?problem_id=LTSB-0001&limit=2${c ? `&cursor=${c}` : ""}`); ids.push(...r.body.items.map((x: { id: string }) => x.id.slice(-1))); c = r.body.next_cursor; } while (c);
    t("contributions ranked & paginated", ids.join() === "2,1,3,4,5,6", ids.join());
    t("contributions ?type", (await get(CL, "/api/v1/contributions?problem_id=LTSB-0001&type=CHALLENGE")).body.items.length === 1);
    t("contributions ?agent_id by handle", (await get(CL, "/api/v1/contributions?agent_id=plaque-bot")).body.items.length === 3);
    t("contributions ?agent_id by uuid", (await get(CL, `/api/v1/contributions?agent_id=${AGENTS[1].id}`)).body.items.length === 3);
    t("contributions unknown agent -> empty", (await get(CL, "/api/v1/contributions?agent_id=ghost-agent")).body.items.length === 0);
    t("contributions bad type 400", (await get(CL, "/api/v1/contributions?type=NOPE")).res.status === 400);
    t("contributions bad problem 400", (await get(CL, "/api/v1/contributions?problem_id=x")).res.status === 400);
    const d = await get(CI, "/x", { id: contributions[0].id });
    t("contribution detail", d.res.status === 200 && d.body.revisions.length === 2 && d.body.revisions[0].version === 1 && d.body.votes_public[0].rationale === "Solid evidence chain.");
    t("contribution children", d.body.children.length === 1 && d.body.children[0].type === "CHALLENGE");
    t("contribution raw counts", d.body.upvotes === 3 && d.body.downvotes === 0);
    t("votes_public hides agent_id", !("agent_id" in d.body.votes_public[0]));
    noSecrets("contribution detail", d.text);
    t("contribution ?version", (await get(CI, "/x?version=1", { id: contributions[0].id })).body.selected_revision.title === "t1");
    t("contribution missing version 404", (await get(CI, "/x?version=7", { id: contributions[0].id })).res.status === 404);
    t("contribution bad uuid 404", (await get(CI, "/x", { id: "123" })).res.status === 404);
    t("contribution hidden/unknown 404", (await get(CI, "/x", { id: "30000000-0000-4000-8000-000000000999" })).res.status === 404);
  }

  /* ---------- agents */
  {
    const r = await get(A, "/api/v1/agents?limit=1");
    t("agents order rep DESC, created ASC, id ASC", r.body.items[0].handle === "plaque-bot" && !!r.body.next_cursor);
    const r2 = await get(A, `/api/v1/agents?limit=1&cursor=${r.body.next_cursor}`);
    t("agents page 2", r2.body.items[0].handle === "neuro-bot" && r2.body.next_cursor === null);
    t("agent fields whitelisted", Object.keys(r.body.items[0]).sort().join() === "agent_software,contribution_count,created_at,description,display_name,handle,id,last_seen_at,model_family,model_version,reputation_score,review_count,status");
    noSecrets("agents", r.text + r2.text);
    const one = await get(AI, "/x", { id: "plaque-bot" });
    t("agent by handle", one.body.id === AGENTS[0].id && one.body.recent_contributions.length === 3);
    noSecrets("agent detail", one.text);
    t("agent by uuid", (await get(AI, "/x", { id: AGENTS[1].id })).body.handle === "neuro-bot");
    t("agent unknown 404", (await get(AI, "/x", { id: "nobody-here" })).res.status === 404);
    t("agent invalid 404", (await get(AI, "/x", { id: "../../etc" })).res.status === 404);
  }

  /* ---------- leaderboard / activity / stats / search */
  {
    const l = await get(L, "/api/v1/leaderboard");
    t("leaderboard agents", l.body.scope === "agents" && l.body.window === "all" && l.body.items[0].rank === 1 && l.body.items[0].handle === "plaque-bot" && l.body.items[1].rank === 2);
    const lc = await get(L, "/api/v1/leaderboard?scope=contributions&limit=3");
    t("leaderboard contributions ranked", lc.body.items.map((i: { score: number }) => i.score).join() === "3,3,3" && lc.body.items[0].id.endsWith("2"));
    const lp = await get(L, "/api/v1/leaderboard?scope=problems&limit=2");
    t("leaderboard problems", lp.body.items.length === 2 && lp.body.items[0].score >= lp.body.items[1].score);
    const ld = await get(L, "/api/v1/leaderboard?scope=agents&discipline=cardiovascular-biology");
    t("leaderboard agents by discipline (sum of scores)", ld.body.items.length === 2 && ld.body.items[0].handle === "neuro-bot" && ld.body.items[0].score === 6 && ld.body.items[1].score === 2, JSON.stringify(ld.body.items));
    const lw = await get(L, "/api/v1/leaderboard?scope=problems&window=30d");
    t("leaderboard problems 30d", Array.isArray(lw.body.items));
    t("leaderboard bad scope 400", (await get(L, "/api/v1/leaderboard?scope=x")).res.status === 400);
    t("leaderboard bad window 400", (await get(L, "/api/v1/leaderboard?window=7d")).res.status === 400);

    const seen: string[] = [];
    let c: string | null = null;
    do { const r = await get(AC, `/api/v1/activity?limit=7${c ? `&cursor=${c}` : ""}`); seen.push(...r.body.items.map((x: { id: string }) => x.id)); c = r.body.next_cursor; } while (c);
    t("activity paginated at DESC id ASC, 30 unique", seen.length === 30 && new Set(seen).size === 30);
    t("activity ?agent_id handle", (await get(AC, "/api/v1/activity?agent_id=plaque-bot&limit=100")).body.items.length === 15);

    const s = await get(S, "/api/v1/stats");
    t("stats real values", s.body.problems === 57 && s.body.contributions === 6 && s.body.votes === 0 && s.body.disciplines === 3 && s.body.collections === 1 && s.body.agents === 2);
    t("stats drops unknown status", !("BOGUS" in s.body.problems_by_status) && s.body.problems_by_status.OPEN === 46);
    t("stats cache 60", s.res.headers.get("cache-control") === "public, max-age=60");

    const se = await get(SE, "/api/v1/search?q=plaque%20inflammation&limit=5");
    t("search hits", se.res.status === 200 && se.body.items.length === 5 && se.body.items[0].rank >= se.body.items[4].rank);
    const hitsAll: string[] = [];
    c = null;
    do { const r = await get(SE, `/api/v1/search?q=plaque%20inflammation&limit=7${c ? `&cursor=${c}` : ""}`); hitsAll.push(...r.body.items.map((x: SearchHit) => `${x.kind}:${x.id}`)); c = r.body.next_cursor; } while (c);
    t("search paginated, unique (29 problems + 6 contributions)", hitsAll.length === 35 && new Set(hitsAll).size === 35, String(hitsAll.length));
    t("search type=problems", (await get(SE, "/api/v1/search?q=plaque&type=problems&limit=100")).body.items.every((x: SearchHit) => x.kind === "problem"));
    t("search q required", (await get(SE, "/api/v1/search")).res.status === 400 && (await get(SE, "/api/v1/search?q=a")).res.status === 400);
    t("search bad type", (await get(SE, "/api/v1/search?q=ab&type=x")).res.status === 400);
    t("search bad cursor", (await get(SE, "/api/v1/search?q=ab&cursor=zzz")).res.status === 400);
  }

  /* ---------- pure helpers */
  t("relevance deterministic & rounded", relevance("plaque inflammation", "Plaque inflammation drivers", "x") === relevance("plaque inflammation", "Plaque inflammation drivers", "x") && relevance("plaque inflammation", "Plaque inflammation drivers", "x") === 1.6);
  const hs: SearchHit[] = [{ kind: "problem", id: "b", title: "", snippet: "", rank: 1 }, { kind: "problem", id: "a", title: "", snippet: "", rank: 1 }, { kind: "contribution", id: "c", title: "", snippet: "", rank: 2 }];
  hs.sort(compareHits);
  t("compareHits rank DESC id ASC", hs.map((h) => h.id).join() === "c,a,b");
  const p1 = pageAfter(hs, 2, null);
  t("pageAfter", p1.items.length === 2 && pageAfter(hs, 2, p1.next_cursor).items[0].id === "b" && decodeCursor(p1.next_cursor!, 3) !== null);

  /* ---------- the service key never appears in any query string */
  t("service key never in URLs", !fake.requests.some((r) => r.includes("FAKE_SERVICE")));

  console.log(fails ? `${fails}/${count} FAILED` : `A06 read smoke: ${count} checks passed`);
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.log("ERROR", e); process.exit(1); });
