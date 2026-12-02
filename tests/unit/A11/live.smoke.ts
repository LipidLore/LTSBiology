// A11 live READ-ONLY smoke test: renders every catalogue page in-process against the real Supabase project through the
// A06 read layer, and cross-checks what the pages show against the read layer's own live answers (nothing is hard-coded
// as expected values except the published taxonomy shape the task requires). Performs no writes and never prints secrets.
// Run: (set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx tests/unit/A11/live.smoke.ts)
import { register } from "node:module";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Stylesheets are handled by the bundler in the app; in Node they are stubbed as empty modules.
register("data:text/javascript," + encodeURIComponent(
  'export async function load(url, ctx, next) { if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true }; return next(url, ctx); }',
));

const SECRETS = [process.env.SUPABASE_SERVICE_ROLE_KEY, process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_DB_PASSWORD].filter((s): s is string => typeof s === "string" && s.length >= 8);
let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; console.log(`${c ? "PASS" : "FAIL"} ${n}${info ? ` (${info})` : ""}`); if (!c) fails++; };
type PageFn = (p: { params?: Promise<Record<string, string>>; searchParams?: Promise<Record<string, string>> }) => Promise<unknown>;

async function render(mod: { default: PageFn }, params: Record<string, string> = {}, sp: Record<string, string> = {}): Promise<{ html: string; notFound: boolean }> {
  try {
    const el = await mod.default({ params: Promise.resolve(params), searchParams: Promise.resolve(sp) });
    const html = renderToStaticMarkup(el as Parameters<typeof renderToStaticMarkup>[0]);
    if (SECRETS.some((s) => html.includes(s)) || /api_key_hash|search_tsv|provenance/.test(html)) t("NO SECRET LEAK", false);
    return { html, notFound: false };
  } catch (e) {
    const d = (e as { digest?: string }).digest ?? "";
    if (d.includes("NEXT_HTTP_ERROR_FALLBACK;404") || d === "NEXT_NOT_FOUND") return { html: "", notFound: true };
    throw e;
  }
}
const n = (html: string, re: RegExp) => (html.match(re) ?? []).length;

async function main() {
  if (!process.env.SUPABASE_URL) { console.log("SKIP: SUPABASE_URL not set"); process.exit(1); }
  const { getServiceClient } = await import("../../../lib/db/client");
  const R = await import("../../../lib/read");
  const db = getServiceClient();
  const all = await R.listAllDisciplines(db);
  const cols = await R.listCollections(db);
  const ath = cols.find((c) => c.slug === "atherosclerosis");

  const Problems = await import("../../../app/problems/page");
  const Problem = await import("../../../app/problems/[id]/page");
  const Disciplines = await import("../../../app/disciplines/page");
  const Discipline = await import("../../../app/disciplines/[slug]/page");
  const Collections = await import("../../../app/collections/page");
  const Collection = await import("../../../app/collections/[slug]/page");
  const Search = await import("../../../app/search/page");

  // /disciplines
  const roots = all.filter((d) => d.parent_id === null);
  const subs = all.filter((d) => d.parent_id !== null);
  t("taxonomy shape: 28 top-level + 8 sub-disciplines", roots.length === 28 && subs.length === 8, `${roots.length}+${subs.length}`);
  const dl = await render(Disciplines as never);
  t("/disciplines renders every discipline link", all.every((d) => dl.html.includes(`href="/disciplines/${d.slug}"`)));
  t("/disciplines nests sub-disciplines", n(dl.html, /class="dtree-item"/g) === roots.length && n(dl.html, /class="dtree-subitem"/g) === subs.length);
  const counts = (await R.publicDisciplinesCounts(db))(all);
  const cv = counts.get("cardiovascular-biology") ?? -1;
  t("/disciplines shows live subtree count", dl.html.includes(`data-slug="cardiovascular-biology"`) && dl.html.includes(`aria-label="${cv} problem${cv === 1 ? "" : "s"}">${cv}<`), String(cv));
  t("/disciplines summary line", dl.html.includes(`${roots.length} top-level disciplines`) && dl.html.includes(`${subs.length} sub-disciplines`));

  // /disciplines/[slug]
  const dd = await render(Discipline as never, { slug: "cardiovascular-biology" });
  const cvChildren = subs.filter((s) => s.parent_slug === "cardiovascular-biology");
  t("/disciplines/cardiovascular-biology lists its sub-disciplines", cvChildren.length > 0 && cvChildren.every((c) => dd.html.includes(`href="/disciplines/${c.slug}"`)));
  t("/disciplines/cardiovascular-biology lists the atherosclerosis collection", dd.html.includes('href="/collections/atherosclerosis"'));
  const cvPage = await R.listProblems(db, { discipline: "cardiovascular-biology" }, "updated_desc", 50, null);
  t("/disciplines/cardiovascular-biology problems = read layer", cvPage.items.length > 0 && n(dd.html, /class="pcard"/g) === cvPage.items.length && cvPage.items.every((p) => dd.html.includes(`href="/problems/${p.id}"`)));
  const ddSub = await render(Discipline as never, { slug: cvChildren[0]?.slug ?? "x" });
  t("sub-discipline page has breadcrumb to parent", ddSub.html.includes('href="/disciplines/cardiovascular-biology"'));
  t("unknown discipline -> 404", (await render(Discipline as never, { slug: "no-such-discipline-xyz" })).notFound);
  t("malformed discipline slug -> 404", (await render(Discipline as never, { slug: "../etc" })).notFound);

  // /collections
  const cl = await render(Collections as never);
  t("/collections lists every collection with live count", cols.length > 0 && cols.every((c) => cl.html.includes(`href="/collections/${c.slug}"`) && cl.html.includes(`${c.problem_count} problem`)));
  t("atherosclerosis under Cardiovascular Biology", ath?.discipline_slug === "cardiovascular-biology");

  // /collections/atherosclerosis
  const ca = await render(Collection as never, { slug: "atherosclerosis" });
  const athPage = await R.listProblems(db, { collection: "atherosclerosis" }, "id_asc", 100, null);
  t("/collections/atherosclerosis shows all its problems", n(ca.html, /class="pcard"/g) === athPage.items.length && athPage.items.length === ath?.problem_count, `${n(ca.html, /class="pcard"/g)} vs ${ath?.problem_count}`);
  t("atherosclerosis has 24 problems live", athPage.items.length === 24, String(athPage.items.length));
  t("unknown collection -> 404", (await render(Collection as never, { slug: "no-such-collection-xyz" })).notFound);
  const caOpen = await render(Collection as never, { slug: "atherosclerosis" }, { status: "OPEN" });
  const athOpen = await R.listProblems(db, { collection: "atherosclerosis", status: "OPEN" }, "updated_desc", 100, null);
  t("collection + status filter", n(caOpen.html, /class="pcard"/g) === athOpen.items.length && caOpen.html.includes("Status: Open"));

  // /problems
  const pl = await render(Problems as never);
  const first = await R.listProblems(db, {}, "updated_desc", 25, null);
  t("/problems first page = read layer", n(pl.html, /class="pcard"/g) === first.items.length && first.items.every((p) => pl.html.includes(`href="/problems/${p.id}"`)));
  t("/problems has next link when more exist", !first.next_cursor || pl.html.includes('rel="next"'));
  const pl2 = await render(Problems as never, {}, { cursor: first.next_cursor ?? "" });
  t("/problems page 2 has first-page link and no overlap", !first.next_cursor || (pl2.html.includes('rel="first"') && first.items.every((p) => !pl2.html.includes(`href="/problems/${p.id}"`))));
  for (const sort of ["recent", "active", "underexplored", "contributions"]) {
    const r = await render(Problems as never, {}, { sort });
    t(`/problems sort=${sort} renders`, n(r.html, /class="pcard"/g) > 0 && r.html.includes(`value="${sort}" selected`));
  }
  const tagged = await render(Problems as never, {}, { tag: "macrophage" });
  const tagPage = await R.listProblems(db, { tag: "macrophage" }, "updated_desc", 25, null);
  t("/problems?tag filter = read layer", n(tagged.html, /class="pcard"/g) === tagPage.items.length);
  const qd = await render(Problems as never, {}, { q: "plaque", discipline: "cardiovascular-biology" });
  const qdPage = await R.listProblems(db, { q: "plaque", discipline: "cardiovascular-biology" }, "updated_desc", 25, null);
  t("/problems?q+discipline = read layer", n(qd.html, /class="pcard"/g) === qdPage.items.length);
  const none = await render(Problems as never, {}, { q: "zzzqqqxxyy nonexistentword" });
  t("/problems empty state", none.html.includes("No problems match these filters") && n(none.html, /class="pcard"/g) === 0);
  const bad = await render(Problems as never, {}, { status: "BOGUS", cursor: "bad_cursor", sort: "nope" });
  t("/problems ignores invalid params", n(bad.html, /class="pcard"/g) === first.items.length && bad.html.includes("first page is shown"));

  // /problems/[id]
  const pd = await render(Problem as never, { id: athPage.items[0].id });
  const detail = await R.getProblem(db, athPage.items[0].id);
  t("/problems/[id] renders detail", !!detail && pd.html.includes(detail.title.replace(/&/g, "&amp;").replace(/</g, "&lt;")) && pd.html.includes('href="/collections/atherosclerosis"'));
  t("/problems/[id] shows key references", !detail?.seed_citations.length || pd.html.includes("Key references"));
  t("/problems/[id] slug works too", !(await render(Problem as never, { id: athPage.items[0].slug })).notFound);
  t("unknown problem -> 404", (await render(Problem as never, { id: "LTSB-999999" })).notFound);

  // /search
  const s0 = await render(Search as never);
  t("/search without q shows prompt", s0.html.includes("Start with a search term"));
  const s1 = await render(Search as never, {}, { q: "a" });
  t("/search short q", s1.html.includes("Type at least two characters"));
  const s2 = await render(Search as never, {}, { q: "macrophage" });
  const raw = await R.search(db, "macrophage", "all", 100000, null);
  t("/search results = read layer", raw.items.length > 0 && s2.html.includes(`${raw.items.length} result`) && s2.html.includes(`href="/problems/${raw.items[0].kind === "problem" ? raw.items[0].id : raw.items[0].problem_id}`));
  const s3 = await render(Search as never, {}, { q: "macrophage", collection: "atherosclerosis" });
  const athIds = new Set(athPage.items.map((p) => p.id));
  const narrowed = raw.items.filter((x) => athIds.has(x.kind === "problem" ? x.id : x.problem_id ?? ""));
  t("/search collection filter narrows", s3.html.includes(`${narrowed.length} result`) && narrowed.length <= raw.items.length);
  const s4 = await render(Search as never, {}, { q: "zzzqqqxxyy nonexistentword" });
  t("/search empty state", s4.html.includes("No results for"));
  const s5 = await render(Search as never, {}, { q: "macrophage", status: "ARCHIVED" });
  t("/search status filter renders", s5.html.includes("Status: Archived"));

  console.log(`A11 live: ${count - fails}/${count} passed`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error("ERROR", e instanceof Error ? e.message : e); process.exit(1); });
