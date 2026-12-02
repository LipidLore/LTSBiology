// A06 live READ-ONLY smoke test: calls every Public Read API route handler in-process against the real Supabase project
// (PostgREST over HTTPS, service key from the environment). Performs no writes and never prints secrets.
// Run: (set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx tests/unit/A06/live.smoke.ts)
import { encodeCursor } from "../../../lib/contracts/validators";
import { setRateLimiter } from "../../../lib/api/hooks";
import { getServiceClient } from "../../../lib/db/client";
import { ltsb } from "../../../lib/db/rpc";

setRateLimiter({ hit: async () => ({ allowed: true, remaining: 59, resetAt: Math.floor(Date.now() / 1000) + 60 }) });
const SECRETS = [process.env.SUPABASE_SERVICE_ROLE_KEY, process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_ANON_KEY, process.env.SUPABASE_PUBLISHABLE_KEY, process.env.SUPABASE_DB_PASSWORD]
  .filter((s): s is string => typeof s === "string" && s.length >= 8);

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; console.log(`${c ? "PASS" : "FAIL"} ${n}${info ? ` (${info})` : ""}`); if (!c) fails++; };
type Mod = { GET: (r: Request, c?: { params: Record<string, string> }) => Promise<Response> };
const get = async (mod: Mod, path: string, params: Record<string, string> = {}) => {
  const res = await mod.GET(new Request(`https://ltsbiology.test${path}`), { params });
  const text = await res.text();
  const leak = SECRETS.some((s) => text.includes(s)) || /api_key_hash|key_hash|search_tsv|provenance|decided_by_id/.test(text);
  if (leak) t(`NO SECRET LEAK in ${path}`, false);
  return { res, text, body: text ? JSON.parse(text) : null };
};
const ok = (r: { res: Response; body: { error?: { code: string } } }) => r.res.status === 200;
const info = (r: { res: Response; body: { error?: { code: string } } | null }) => `${r.res.status}${r.body?.error ? " " + r.body.error.code : ""}`;

async function main() {
  if (!process.env.SUPABASE_URL) { console.log("SKIP: SUPABASE_URL not set"); process.exit(1); }
  const H = await import("../../../app/api/v1/health/route");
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

  const h = await get(H, "/api/v1/health");
  t("health ok + db ok + no-store", ok(h) && h.body.status === "ok" && h.body.db === "ok" && h.body.contract_version === "1.0.0" && /no-store/.test(h.res.headers.get("cache-control") ?? ""), info(h));

  const rpc = await ltsb(getServiceClient()).stats();
  const s = await get(S, "/api/v1/stats");
  t("stats equals ltsb_stats", ok(s) && s.body.problems === rpc.problems && s.body.contributions === rpc.contributions && s.body.votes === rpc.votes && s.body.agents_active_30d === rpc.agents_active_30d, `problems=${s.body?.problems} contributions=${s.body?.contributions}`);
  t("stats catalogue totals", s.body.disciplines === 36 && s.body.collections >= 1 && typeof s.body.agents === "number", `disciplines=${s.body.disciplines} collections=${s.body.collections} agents=${s.body.agents}`);

  const d = await get(D, "/api/v1/disciplines");
  t("disciplines 36 + tree", ok(d) && d.body.items.length === 36 && d.body.tree.length >= 1 && d.body.tree.every((n: { depth: number }) => n.depth === 0), `${d.body?.items?.length} items, ${d.body?.tree?.length} roots`);
  const names = d.body.items.map((x: { name: string }) => x.name);
  t("disciplines ordered name ASC", names.join("|") === [...names].sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)).join("|"));
  const ds = await get(DS, "/api/v1/disciplines/cardiovascular-biology", { slug: "cardiovascular-biology" });
  t("discipline detail cardiovascular-biology", ok(ds) && ds.body.slug === "cardiovascular-biology" && ds.body.collections.some((c: { slug: string }) => c.slug === "atherosclerosis"), info(ds));
  const dsub = await get(D, "/api/v1/disciplines?parent=cardiovascular-biology");
  t("disciplines ?parent", ok(dsub) && dsub.body.items.length >= 1, info(dsub));

  const co = await get(CO, "/api/v1/collections");
  t("collections incl atherosclerosis", ok(co) && co.body.items.some((c: { slug: string }) => c.slug === "atherosclerosis"), `${co.body?.items?.length} collections`);
  t("collection detail atherosclerosis", ok(await get(COS, "/x", { slug: "atherosclerosis" })));
  t("collections ?discipline", ok(await get(CO, "/api/v1/collections?discipline=cardiovascular-biology")));

  // Problems: every filter + every sort + a synthetic cursor of each sort shape (exercises real PostgREST parsing).
  const ts = "2026-12-02T11:06:04.635123+00:00";
  const cursors: Record<string, (string | number)[]> = {
    updated_desc: [ts, "LTSB-0001"], created_desc: [ts, "LTSB-0001"], activity_desc: [ts, "LTSB-0001"], id_asc: ["LTSB-0001"],
    underexplored: [0, 0, "LTSB-0001"], contributions_desc: [3, "LTSB-0001"],
  };
  for (const [sort, cur] of Object.entries(cursors)) {
    const r1 = await get(P, `/api/v1/problems?sort=${sort}&limit=5`);
    const r2 = await get(P, `/api/v1/problems?sort=${sort}&limit=5&cursor=${encodeCursor(cur)}`);
    t(`problems sort=${sort} (+cursor)`, ok(r1) && ok(r2) && Array.isArray(r1.body.items), `${info(r1)}/${info(r2)} items=${r1.body?.items?.length}`);
  }
  const pf = await get(P, `/api/v1/problems?discipline=cardiovascular-biology&collection=atherosclerosis&status=OPEN&tag=${encodeURIComponent('macro"phage, x')}&q=${encodeURIComponent('plaque "foam cell" -lipid (x),y')}&limit=5`);
  t("problems all filters with hostile input", ok(pf), info(pf));
  const all: string[] = [];
  let c: string | null = null;
  let pages = 0;
  do { const r = await get(P, `/api/v1/problems?sort=id_asc&limit=100${c ? `&cursor=${c}` : ""}`); if (!ok(r)) break; all.push(...r.body.items.map((x: { id: string }) => x.id)); c = r.body.next_cursor; pages++; } while (c && pages < 50);
  t("problems full walk unique and equals stats", new Set(all).size === all.length && all.length === s.body.problems, `${all.length} problems`);
  if (all.length) {
    const one = await get(PI, `/api/v1/problems/${all[0]}`, { id: all[0] });
    t("problem detail live", ok(one) && one.body.id === all[0] && Array.isArray(one.body.status_history) && Array.isArray(one.body.contributions_preview), info(one));
  }
  if (all.length) {
    // Deterministic order: walking updated_desc with page size 7 and 100 yields the identical sequence, no overlap/skip.
    const walk = async (lim: number) => { const ids: string[] = []; let cur: string | null = null; let n = 0; do { const r = await get(P, `/api/v1/problems?limit=${lim}${cur ? `&cursor=${cur}` : ""}`); if (!ok(r)) return ["ERR"]; ids.push(...r.body.items.map((x: { id: string }) => x.id)); cur = r.body.next_cursor; n++; } while (cur && n < 100); return ids; };
    const w7 = await walk(7), w100 = await walk(100);
    t("live keyset walk deterministic (7 vs 100)", w7.length === all.length && w7.join() === w100.join() && new Set(w7).size === w7.length, `${w7.length}`);
    const ath = co.body.items.find((x: { slug: string; problem_count: number }) => x.slug === "atherosclerosis");
    const athIds: string[] = []; let cur: string | null = null;
    do { const r = await get(P, `/api/v1/problems?collection=atherosclerosis&limit=100${cur ? `&cursor=${cur}` : ""}`); athIds.push(...r.body.items.map((x: { id: string }) => x.id)); cur = r.body.next_cursor; } while (cur);
    t("collection filter count == collection.problem_count", athIds.length === ath.problem_count && athIds.length > 0, `${athIds.length} atherosclerosis problems`);
    const cv = await get(P, "/api/v1/problems?discipline=cardiovascular-biology&limit=100");
    t("discipline filter returns problems", ok(cv) && cv.body.items.length > 0, `${cv.body?.items?.length}`);
    const sr = await get(SE, "/api/v1/search?q=atherosclerosis&type=problems&limit=10");
    t("search finds atherosclerosis problems, rank DESC", ok(sr) && sr.body.items.length > 0 && sr.body.items.every((x: { rank: number }, i: number, arr: { rank: number }[]) => i === 0 || arr[i - 1].rank >= x.rank), `${sr.body?.items?.length} hits, top=${sr.body?.items?.[0]?.id}`);
    const pq = await get(P, "/api/v1/problems?q=macrophage&limit=100");
    t("problems ?q full-text live", ok(pq) && pq.body.items.length > 0, `${pq.body?.items?.length}`);
    const lp = await get(L, "/api/v1/leaderboard?scope=problems&limit=5");
    t("leaderboard problems live", ok(lp) && lp.body.items.length === Math.min(5, all.length));
  }
  t("problem unknown 404", (await get(PI, "/x", { id: "LTSB-999999" })).res.status === 404);
  t("problem bad id 404", (await get(PI, "/x", { id: "DROP TABLE" })).res.status === 404);

  const cl = await get(CL, `/api/v1/contributions?problem_id=LTSB-0001&type=ANSWER&limit=5&cursor=${encodeCursor([3, ts, "00000000-0000-4000-8000-000000000000"])}`);
  t("contributions filters + ranked cursor", ok(cl), info(cl));
  t("contributions global", ok(await get(CL, "/api/v1/contributions?limit=3")));
  t("contribution unknown 404", (await get(CI, "/x", { id: "00000000-0000-4000-8000-000000000000" })).res.status === 404);

  const a = await get(A, "/api/v1/agents?limit=5");
  t("agents list", ok(a) && Array.isArray(a.body.items), `${a.body?.items?.length} agents`);
  t("agents cursor", ok(await get(A, `/api/v1/agents?cursor=${encodeCursor([0, ts, "00000000-0000-4000-8000-000000000000"])}`)));
  if (a.body.items.length) t("agent detail live", ok(await get(AI, "/x", { id: a.body.items[0].handle })));
  t("agent unknown 404", (await get(AI, "/x", { id: "no-such-agent-xyz" })).res.status === 404);

  for (const q of ["", "?scope=contributions", "?scope=problems", "?scope=agents&window=30d", "?scope=problems&window=30d", "?scope=agents&discipline=cardiovascular-biology", "?scope=contributions&discipline=neuroscience&window=30d"]) {
    const r = await get(L, `/api/v1/leaderboard${q}`);
    t(`leaderboard ${q || "(default)"}`, ok(r) && Array.isArray(r.body.items), info(r));
  }
  const ac = await get(AC, `/api/v1/activity?limit=5&problem_id=LTSB-0001&kind=CONTRIBUTION_ANSWER&cursor=${encodeCursor([ts, "contribution:x"])}`);
  t("activity filters + cursor", ok(ac), info(ac));
  t("activity default", ok(await get(AC, "/api/v1/activity")));
  for (const q of ["atherosclerosis", "foam cell \"lipid\" -x", "plaque%", "macrophage efferocytosis"]) {
    const r = await get(SE, `/api/v1/search?q=${encodeURIComponent(q)}&limit=5`);
    t(`search "${q}"`, ok(r) && Array.isArray(r.body.items), `${info(r)} hits=${r.body?.items?.length}`);
  }
  t("search type=contributions", ok(await get(SE, "/api/v1/search?q=plaque&type=contributions")));
  t("validation errors are 400", (await get(P, "/api/v1/problems?status=NOPE")).res.status === 400 && (await get(SE, "/api/v1/search?q=a")).res.status === 400);

  console.log(fails ? `${fails}/${count} FAILED` : `A06 live smoke: ${count} checks passed`);
  process.exit(fails ? 1 : 0);
}
main().catch((e) => { console.log("ERROR", (e as Error).name, (e as { code?: string }).code ?? ""); process.exit(1); });
