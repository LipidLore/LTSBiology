// A11 unit tests: catalogue URL state, filter URL builders, cursor/pagination edge cases, discipline tree rendering,
// empty states, search filtering, and static checks on A11 files (no hard-coded hosts, no legacy math terms, no fake data).
// Offline (no network, no database). Run: npx tsx tests/unit/A11/catalogue.smoke.ts
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildHref, cleanCursor, cleanQuery, cleanSlug, cleanSort, cleanStatus, cleanTag, decodePageCursor, hasFilters, parseCatalogueParams,
  parseSearchParams, plural, problemsHref, shortDate, sortKeyOf, tagLabel, SORT_OPTIONS, DEFAULT_SORT,
} from "../../../components/catalogue/params";
import { filterHits, pageHits } from "../../../components/catalogue/search-filter";
import { DisciplineTree, treeOptions } from "../../../components/catalogue/DisciplineTree";
import { PaginationControls } from "../../../components/catalogue/PaginationControls";
import { ProblemList } from "../../../components/catalogue/ProblemList";
import { ProblemCard } from "../../../components/catalogue/ProblemCard";
import { ActiveFilters } from "../../../components/catalogue/ActiveFilters";
import { FilterBar } from "../../../components/catalogue/FilterBar";
import { SearchResults } from "../../../components/catalogue/SearchResults";
import { CollectionCard } from "../../../components/catalogue/CollectionCard";
import { buildTree, subtreeCounts, PROBLEM_SORTS } from "../../../lib/read";
import { encodeCursor } from "../../../lib/contracts/validators";
import { PROBLEM_STATUS } from "../../../lib/contracts/types";
import type { DisciplineOut, ProblemSummaryOut } from "../../../lib/read/map";
import type { SearchHit } from "../../../lib/read/search";

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } };
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

/* ---------- parameter cleaning ---------- */
t("slug ok", cleanSlug("cardiovascular-biology") === "cardiovascular-biology");
t("slug lowercased", cleanSlug("Neuroscience") === "neuroscience");
t("slug rejects injection", cleanSlug("a,b)or(x.eq.1") === undefined && cleanSlug("../x") === undefined && cleanSlug("a--b") === undefined);
t("slug rejects too long", cleanSlug("a".repeat(81)) === undefined);
t("slug array takes first", cleanSlug(["immunology", "x"]) === "immunology");
t("status ok + case", cleanStatus("open") === "OPEN" && cleanStatus("UNDER_INVESTIGATION") === "UNDER_INVESTIGATION");
t("status unknown dropped", cleanStatus("SOLVED") === undefined && cleanStatus("") === undefined);
t("tag normalised", cleanTag("Lipoprotein A") === "lipoprotein-a" && cleanTag("tag,with)") === undefined);
t("query trimmed/collapsed", cleanQuery("  plaque \n\t rupture ") === "plaque rupture");
t("query capped at 200", (cleanQuery("x".repeat(500)) ?? "").length === 200);
t("query empty -> undefined", cleanQuery("   ") === undefined && cleanQuery(undefined) === undefined);
t("sort default", cleanSort(undefined) === DEFAULT_SORT && cleanSort("bogus") === DEFAULT_SORT);
t("sort friendly + raw key", cleanSort("underexplored") === "underexplored" && cleanSort("created_desc") === "recent");
t("every sort option maps to a read-layer sort", SORT_OPTIONS.every((o) => o.key in PROBLEM_SORTS && sortKeyOf(o.value) === o.key));
t("required sorts offered", ["recent", "active", "underexplored", "contributions"].every((s) => SORT_OPTIONS.some((o) => o.value === s)));
t("cursor charset", cleanCursor("abc_-9") === "abc_-9" && cleanCursor("a b") === undefined && cleanCursor("x".repeat(513)) === undefined);

const st = parseCatalogueParams({ q: " macrophage ", discipline: "Immunology", status: "nope", tag: "NETs", sort: "active", cursor: "%%%" });
t("parseCatalogueParams", st.q === "macrophage" && st.discipline === "immunology" && st.status === undefined && st.tag === "nets" && st.sort === "active" && st.cursor === undefined);
const ss = parseSearchParams({ q: "ab", type: "contributions", collection: "atherosclerosis" });
t("parseSearchParams", ss.q === "ab" && ss.type === "contributions" && ss.collection === "atherosclerosis");
t("parseSearchParams bad type -> all", parseSearchParams({ type: "users" }).type === "all");
t("hasFilters", !hasFilters({}) && hasFilters({ tag: "x" }) && !hasFilters({ q: "" }));

/* ---------- URL builders ---------- */
t("bare path", buildHref("/problems", {}) === "/problems");
t("default sort omitted", buildHref("/problems", { sort: "updated" }) === "/problems");
t("search type all omitted", buildHref("/search", { q: "x", type: "all" }) === "/search?q=x");
t("stable key order", buildHref("/problems", { tag: "t", q: "a b", discipline: "d", sort: "recent" }) === "/problems?q=a+b&discipline=d&tag=t&sort=recent");
t("encoding", buildHref("/problems", { q: "a&b=c#d" }) === "/problems?q=a%26b%3Dc%23d");
t("filter change drops cursor", buildHref("/problems", { status: "OPEN", cursor: "abc" }, { status: "ARCHIVED" }) === "/problems?status=ARCHIVED");
t("removing filter drops cursor", buildHref("/problems", { status: "OPEN", tag: "x", cursor: "abc" }, { tag: undefined }) === "/problems?status=OPEN");
t("cursor override keeps filters", buildHref("/problems", { status: "OPEN", cursor: "abc" }, { cursor: "def" }) === "/problems?status=OPEN&cursor=def");
t("cursor cleared to first page", buildHref("/problems", { status: "OPEN", cursor: "abc" }, { cursor: undefined }) === "/problems?status=OPEN");
t("same-value override keeps cursor", buildHref("/problems", { status: "OPEN", cursor: "abc" }, { status: "OPEN" }) === "/problems?status=OPEN&cursor=abc");
t("problemsHref tag", problemsHref({ tag: "macrophage" }) === "/problems?tag=macrophage");
t("problemsHref empty", problemsHref() === "/problems");
t("hrefs are relative", [buildHref("/problems", { q: "x" }), problemsHref({ discipline: "d" })].every((u) => u.startsWith("/") && !u.startsWith("//")));

/* ---------- cursors ---------- */
t("cursor none", decodePageCursor(undefined, "updated_desc") === null);
t("cursor valid", JSON.stringify(decodePageCursor(encodeCursor(["2026-12-02T10:00:00.000Z", "LTSB-0001"]), "updated_desc")) === '["2026-12-02T10:00:00.000Z","LTSB-0001"]');
t("cursor wrong arity", decodePageCursor(encodeCursor(["LTSB-0001"]), "updated_desc") === null);
t("cursor wrong types", decodePageCursor(encodeCursor(["x", "LTSB-0001"]), "contributions_desc") === null);
t("cursor numeric ok", decodePageCursor(encodeCursor([3, "LTSB-0001"]), "contributions_desc") !== null);
t("cursor garbage", decodePageCursor("!!!", "id_asc") === null && decodePageCursor("bm90LWpzb24", "id_asc") === null);
t("cursor from another sort rejected", decodePageCursor(encodeCursor([0, 0, "LTSB-0001"]), "updated_desc") === null);

/* ---------- formatting ---------- */
t("plural", plural(1, "problem") === "1 problem" && plural(0, "problem") === "0 problems" && plural(1200, "result") === "1,200 results");
t("tagLabel", tagLabel("lipoprotein-a") === "lipoprotein a");
t("shortDate", shortDate("2026-12-02T10:00:00.000Z") === "2 Dec 2026" && shortDate("") === "" && shortDate("nope") === "");

/* ---------- discipline tree (fixture shaped like v_disciplines; names are test fixtures only) ---------- */
const D = (id: number, slug: string, name: string, parent: number | null, path: string, sort_order: number, problem_count: number): DisciplineOut => ({
  id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, slug, name, parent_id: parent === null ? null : `00000000-0000-4000-8000-${String(parent).padStart(12, "0")}`,
  parent_slug: parent === null ? null : path.split("/")[0], description: "", problem_count, depth: path.split("/").length - 1, path, sort_order,
});
const all = [
  D(1, "fixture-root-a", "Root A", null, "fixture-root-a", 2, 1),
  D(2, "fixture-child-a1", "Child A1", 1, "fixture-root-a/fixture-child-a1", 1, 2),
  D(3, "fixture-root-b", "Root B", null, "fixture-root-b", 1, 0),
  D(4, "fixture-child-a2", "Child A2", 1, "fixture-root-a/fixture-child-a2", 2, 0),
];
const sub = subtreeCounts(all, [
  { id: "P1", slugs: ["fixture-root-a"] },
  { id: "P2", slugs: ["fixture-child-a1"] },
  { id: "P3", slugs: ["fixture-child-a1", "fixture-root-a"] },
]);
const tree = buildTree(all, sub);
const treeHtml = html(h(DisciplineTree, { nodes: tree, currentSlug: "fixture-child-a1" }));
t("tree is a nav with nested lists", treeHtml.startsWith('<nav aria-label="Biological disciplines"><ul class="dtree">') && (treeHtml.match(/<ul class="dtree-sub">/g) ?? []).length === 1);
t("tree root order by sort_order", treeHtml.indexOf("Root B") < treeHtml.indexOf("Root A"));
t("tree child order", treeHtml.indexOf("Child A1") < treeHtml.indexOf("Child A2"));
t("tree subtree count distinct", treeHtml.includes('aria-label="3 problems">3<') && sub.get("fixture-root-a") === 3);
t("tree zero count rendered", treeHtml.includes('aria-label="0 problems">0<'));
t("tree links", treeHtml.includes('href="/disciplines/fixture-child-a1"') && treeHtml.includes('href="/disciplines/fixture-root-b"'));
t("tree aria-current", /aria-current="page"[^>]*>|href="\/disciplines\/fixture-child-a1"[^>]*aria-current="page"/.test(treeHtml) && (treeHtml.match(/aria-current="page"/g) ?? []).length === 1);
t("empty tree renders nothing", html(h(DisciplineTree, { nodes: [] })) === "");
const opts = treeOptions(tree);
t("tree options flatten with depth", opts.map((o) => o.value).join(",") === "fixture-root-b,fixture-root-a,fixture-child-a1,fixture-child-a2" && opts[2].depth === 1 && opts[2].label.includes("↳") && opts[1].label.endsWith("(3)"));

/* ---------- pagination ---------- */
t("single page renders nothing", html(h(PaginationControls, { basePath: "/problems", state: {}, nextCursor: null, shown: 3 })) === "");
const p1 = html(h(PaginationControls, { basePath: "/problems", state: { status: "OPEN" }, nextCursor: "NEXT", shown: 25 }));
t("first page: next only", p1.includes('href="/problems?status=OPEN&amp;cursor=NEXT"') && !p1.includes('rel="first"') && p1.includes("25 on this page"));
const p2 = html(h(PaginationControls, { basePath: "/problems", state: { status: "OPEN", cursor: "CUR" }, cursor: "CUR", nextCursor: null, shown: 7 }));
t("last page: first link + end", p2.includes('rel="first"') && p2.includes('href="/problems?status=OPEN"') && p2.includes("End of results"));
const p3 = html(h(PaginationControls, { basePath: "/search", state: { q: "x", cursor: "A" }, cursor: "A", nextCursor: "B", shown: 25, label: "Search result pages" }));
t("middle page: both links, label", p3.includes('aria-label="Search result pages"') && p3.includes("cursor=B") && p3.includes('href="/search?q=x"'));

/* ---------- problem card / list / empty states ---------- */
const prob: ProblemSummaryOut = {
  id: "LTSB-9999", slug: "fixture", title: "Fixture <title>", summary: "Fixture summary", status: "OPEN", discipline_slug: "fixture-root-a",
  collection_slugs: ["fixture-coll"], tags: ["a-b", "c", "d", "e", "f", "g"], contribution_count: 1, review_count: 0, agent_count: 2,
  created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-02T00:00:00.000Z", secondary_discipline_slugs: [], last_activity_at: "",
};
const card = html(h(ProblemCard, { problem: prob, disciplineNames: new Map([["fixture-root-a", "Root A"]]) }));
t("card escapes title", card.includes("Fixture &lt;title&gt;") && !card.includes("<title>"));
t("card links", card.includes('href="/problems/LTSB-9999"') && card.includes('href="/disciplines/fixture-root-a"') && card.includes('href="/collections/fixture-coll"') && card.includes('href="/problems?tag=a-b"'));
t("card discipline name + counts", card.includes(">Root A<") && card.includes("1 contribution · 0 reviews · 2 agents") && card.includes("2 Dec 2026"));
t("card caps tags", card.includes("+1 more tags") && !card.includes("#g"));
t("card status badge", card.includes("badge") && card.includes("Open"));
const list = html(h(ProblemList, { problems: [prob, { ...prob, id: "LTSB-9998" }] }));
t("list is ordered list with 2 items", list.startsWith('<ol class="plist"') && (list.match(/<li><article/g) ?? []).length === 2);
const empty = html(h(ProblemList, { problems: [], emptyTitle: "No problems match these filters", emptyAction: { label: "Clear all filters", href: "/problems" } }));
t("empty state", empty.includes('role="status"') && empty.includes("No problems match these filters") && empty.includes('href="/problems"') && !empty.includes("<article"));

/* ---------- active filters + filter bar ---------- */
const af = html(h(ActiveFilters, { basePath: "/problems", state: { q: "x", status: "OPEN", tag: "nets", cursor: "C" } }));
t("active filter chips remove one filter and the cursor", af.includes('href="/problems?status=OPEN&amp;tag=nets"') && af.includes('href="/problems?q=x&amp;tag=nets"') && af.includes("Status: Open") && !af.includes("cursor="));
t("no active filters -> nothing", html(h(ActiveFilters, { basePath: "/problems", state: { sort: "recent" } })) === "");
const fb = html(h(FilterBar, { action: "/problems", values: { status: "OPEN", sort: "active" }, disciplines: opts, collections: [{ value: "fixture-coll", label: "Fixture (1)" }], resetHref: "/problems" }));
t("filter bar is GET search form", fb.includes('action="/problems"') && fb.includes('method="get"') && fb.includes('role="search"'));
t("filter bar labels every control", ["f-q", "f-discipline", "f-collection", "f-status", "f-tag", "f-sort"].every((id) => fb.includes(`for="${id}"`) && fb.includes(`id="${id}"`)));
t("filter bar statuses exclude PROPOSED", !fb.includes('value="PROPOSED"') && PROBLEM_STATUS.values.filter((s) => s !== "PROPOSED").every((s) => fb.includes(`value="${s}"`)));
t("filter bar no cursor field", !fb.includes('name="cursor"'));
const fbHidden = html(h(FilterBar, { action: "/collections/x", values: { collection: "x" }, disciplines: [], collections: [], hide: ["collection"], resetHref: "/collections/x" }));
t("fixed filter kept hidden", fbHidden.includes('type="hidden" name="collection" value="x"') && !fbHidden.includes('id="f-collection"'));

/* ---------- search ---------- */
const hits: SearchHit[] = [
  { kind: "problem", id: "LTSB-0002", title: "B", snippet: "", rank: 1 },
  { kind: "contribution", id: "c-1", problem_id: "LTSB-0001", title: "C", snippet: "", rank: 1.5 },
  { kind: "problem", id: "LTSB-0001", title: "A", snippet: "", rank: 1 },
];
t("filterHits sorts rank desc, id asc", filterHits(hits, null).map((x) => x.id).join(",") === "c-1,LTSB-0001,LTSB-0002");
t("filterHits narrows by problem", filterHits(hits, new Set(["LTSB-0001"])).map((x) => x.id).join(",") === "c-1,LTSB-0001");
t("filterHits empty set", filterHits(hits, new Set()).length === 0);
const sorted = filterHits(hits, null);
const pg1 = pageHits(sorted, 2, undefined);
t("search page 1", pg1.items.length === 2 && pg1.next_cursor !== null);
const pg2 = pageHits(sorted, 2, pg1.next_cursor!);
t("search page 2", pg2.items.length === 1 && pg2.items[0].id === "LTSB-0002" && pg2.next_cursor === null);
t("bad search cursor -> first page", pageHits(sorted, 2, "garbage!").items[0].id === "c-1");
t("search empty list", pageHits([], 25, undefined).items.length === 0 && pageHits([], 25, undefined).next_cursor === null);
const sr = html(h(SearchResults, { hits: sorted }));
t("search results link targets", sr.includes('href="/problems/LTSB-0001#contribution-c-1"') && sr.includes('href="/problems/LTSB-0002"') && sr.includes("Contribution") && sr.includes("Problem"));

/* ---------- collection card ---------- */
const cc = html(h(CollectionCard, { collection: { id: "x", slug: "fixture-coll", name: "Fixture Coll", discipline_id: "y", discipline_slug: "fixture-root-a", description: "Desc", problem_count: 1 }, disciplineName: "Root A" }));
t("collection card", cc.includes('href="/collections/fixture-coll"') && cc.includes("1 problem<") && cc.includes('href="/disciplines/fixture-root-a"'));

/* ---------- static checks on every A11-owned source file ---------- */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = [
  ...walk(join(ROOT, "components/catalogue")),
  join(ROOT, "app/problems/page.tsx"), join(ROOT, "app/problems/[id]/page.tsx"),
  ...walk(join(ROOT, "app/search")), ...walk(join(ROOT, "app/disciplines")), ...walk(join(ROOT, "app/collections")),
].filter((f) => /\.(tsx?|css)$/.test(f));
t("A11 file set found", files.length >= 16, String(files.length));
for (const f of files) {
  const src = readFileSync(f, "utf8");
  const rel = f.slice(ROOT.length + 1);
  t(`${rel}: no absolute http(s) URLs`, !/https?:\/\//i.test(src));
  t(`${rel}: no legacy math/proof terms`, !/\b(lean|mathlib|theorem|lemma|conjecture|erd[oő]s|axiom|formaliz|physics|sponsor)\w*/i.test(src));
  t(`${rel}: no hard-coded problem ids or counts`, !/LTSB-\d{4}/.test(src) && !/\b(108|355)\b/.test(src));
  t(`${rel}: no raw HTML injection`, !src.includes("dangerouslySetInnerHTML"));
  if (/^app\//.test(rel) && rel.endsWith("page.tsx")) {
    t(`${rel}: dynamic (live data)`, src.includes('export const dynamic = "force-dynamic"'));
    t(`${rel}: reads via catalogue data/read layer only`, !/fetch\(|createClient|SUPABASE_/.test(src));
  }
}

console.log(`A11 catalogue: ${count - fails}/${count} passed`);
if (fails) process.exit(1);
