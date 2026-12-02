// Smoke tests for A19 (health probe, edge cache rules, cron dispatch). Run: npx tsx tests/unit/A19/deploy.smoke.ts
import { probeDb, supabaseHeaders } from "../../../worker/health";
import { apiCacheable, apiStoreTtl, apiCached } from "../../../worker/apicache";
import { runScheduled, CRON_LEASE_SWEEP, CRON_KEEPALIVE } from "../../../worker/cron";

let fails = 0;
const t = (n: string, c: boolean) => { if (!c) { fails++; console.log("FAIL", n); } };
const realFetch = globalThis.fetch;
const KEY = "sb_secret_" + "x".repeat(24);
const ENV = { SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co", SUPABASE_SERVICE_ROLE_KEY: KEY };
const mock = (impl: (url: string, init?: RequestInit) => Response | Promise<Response>) => { (globalThis as any).fetch = async (u: any, i?: any) => impl(String(u), i); };

// ---- probeDb
let p = await probeDb({});
t("unconfigured without env", p.db === "unconfigured");
p = await probeDb({ SUPABASE_URL: "http://evil.example", SUPABASE_SERVICE_ROLE_KEY: KEY });
t("non-supabase/non-https url rejected", p.db === "unconfigured");
let seen: { url: string; headers: Record<string, string> } | null = null;
mock((u, i) => { seen = { url: u, headers: i?.headers as Record<string, string> }; return new Response("[]", { status: 200 }); });
p = await probeDb(ENV);
t("ok when REST answers 200", p.db === "ok" && p.migrations === "applied");
t("probe hits REST settings table", !!seen && (seen as any).url.endsWith("/rest/v1/settings?select=key&limit=1"));
t("sb_secret sent as apikey only", !!seen && (seen as any).headers.apikey === KEY && !("authorization" in (seen as any).headers));
t("jwt key sent as bearer too", "authorization" in supabaseHeaders("eyJ" + "a".repeat(30)));
mock(() => new Response(JSON.stringify({ code: "PGRST205", message: "secret detail" }), { status: 404 }));
p = await probeDb(ENV);
t("missing table = db ok, migrations pending", p.db === "ok" && p.migrations === "pending");
mock(() => new Response("boom", { status: 500 }));
p = await probeDb(ENV);
t("5xx = error", p.db === "error");
mock(() => { throw new Error("connect ECONNREFUSED https://abcdefghijklmnopqrst.supabase.co " + KEY); });
p = await probeDb(ENV);
t("throw = error, no detail leaked", p.db === "error" && !JSON.stringify(p).includes(KEY) && !JSON.stringify(p).includes("supabase"));

// ---- apicache
const g = (path: string, h: Record<string, string> = {}) => new Request("https://x.workers.dev" + path, { headers: h });
t("public list cacheable", apiCacheable(g("/api/v1/problems?limit=10"), new URL("https://x/api/v1/problems?limit=10")));
for (const path of ["/api/v1/health", "/api/v1/admin/queue", "/api/v1/agents/me", "/api/v1/desk/next", "/stats", "/api/stats"])
  t("never cached: " + path, !apiCacheable(g(path), new URL("https://x" + path)));
for (const h of ["authorization", "x-api-key", "cookie"])
  t("private header bypass: " + h, !apiCacheable(g("/api/v1/problems", { [h]: "v" }), new URL("https://x/api/v1/problems")));
t("POST never cached", !apiCacheable(new Request("https://x/api/v1/problems", { method: "POST" }), new URL("https://x/api/v1/problems")));
const json = (cc: string, extra: Record<string, string> = {}, status = 200) => new Response("{}", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": cc, ...extra } });
t("public max-age stored", apiStoreTtl(json("public, max-age=30")) === 30);
t("ttl capped at 300", apiStoreTtl(json("public, max-age=86400")) === 300);
t("private not stored", apiStoreTtl(json("private, no-store")) === 0);
t("no cache-control not stored", apiStoreTtl(json("")) === 0);
t("set-cookie not stored", apiStoreTtl(json("public, max-age=30", { "set-cookie": "a=b" })) === 0);
t("error not stored", apiStoreTtl(json("public, max-age=30", {}, 404)) === 0);
const store = new Map<string, Response>();
const cache = { match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => { store.set(r.url, res); } } as unknown as Cache;
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
let origin = 0;
const url = new URL("https://x/api/v1/problems?limit=5");
const o = async () => { origin++; return json("public, max-age=30"); };
const r1 = await apiCached(g("/api/v1/problems?limit=5"), url, cache, ctx, o);
await Promise.all(pending);
const r2 = await apiCached(g("/api/v1/problems?limit=5"), url, cache, ctx, o);
t("miss then hit", r1.headers.get("x-ltsb-cache") === "MISS" && r2.headers.get("x-ltsb-cache") === "HIT" && origin === 1);

// ---- cron
const calls: string[] = [];
mock((u) => { calls.push(u); return new Response("[]", { status: 200 }); });
const logs: string[] = []; const log = console.log; console.log = (s: string) => logs.push(String(s));
await runScheduled(CRON_KEEPALIVE, ENV);
await runScheduled(CRON_LEASE_SWEEP, ENV);
console.log = log;
t("keepalive reads settings", calls[0]?.includes("/rest/v1/settings"));
t("sweep calls rpc", calls[1]?.includes("/rest/v1/rpc/ltsb_sweep_expired_leases"));
t("logs carry no key/url", !logs.join("").includes(KEY) && !logs.join("").includes("supabase.co"));

// ---- health route (real handler)
{
  const { GET } = await import("../../../app/api/v1/health/route");
  const call = async () => { const res = await GET(new Request("https://x.workers.dev/api/v1/health")); return { res, body: (await res.json()) as Record<string, unknown> }; };
  delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  let r = await call();
  t("health unconfigured: 200 degraded", r.res.status === 200 && r.body.status === "degraded" && r.body.db === "unconfigured" && r.body.service === "ltsbiology");
  t("health no-store", r.res.headers.get("cache-control") === "private, no-store");
  t("health has timestamp", typeof r.body.timestamp === "string" && !Number.isNaN(Date.parse(r.body.timestamp as string)));
  process.env.SUPABASE_URL = ENV.SUPABASE_URL; process.env.SUPABASE_SERVICE_ROLE_KEY = KEY;
  mock(() => new Response("[]", { status: 200 }));
  r = await call();
  t("health ok: 200 db ok", r.res.status === 200 && r.body.status === "ok" && r.body.db === "ok");
  mock(() => { throw new Error("stack secret " + KEY); });
  r = await call();
  const raw = JSON.stringify(r.body);
  t("health down: 503, no leak", r.res.status === 503 && r.body.status === "down" && !raw.includes(KEY) && !raw.includes("stack") && !raw.includes("supabase.co"));
}

(globalThis as any).fetch = realFetch;
if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("A19 deploy smoke: all passed");
