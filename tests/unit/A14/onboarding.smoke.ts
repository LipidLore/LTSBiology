// A14 Agent Onboarding smoke tests: /join.txt, /agent.txt, /openapi.json, /p/{id}/brief.txt route handlers end-to-end
// (brief against the A06 in-memory PostgREST emulator, no network) plus static checks on the /join page and A14 docs.
// Run: npx tsx tests/unit/A14/onboarding.smoke.ts
import { readFileSync } from "node:fs";
import { installFakePostgrest, type Fake } from "../A06/fake-postgrest";
import { API_PREFIX, CONTRACT_VERSION, ERROR_CODE } from "../../../lib/contracts/types";
import { SITE } from "../../../lib/site";
import { originOfRequest } from "../../../lib/onboarding/origin";
import { OPERATIONS, buildOpenApi } from "../../../lib/onboarding/openapi";
import { joinText, agentText } from "../../../lib/onboarding/text";
import * as joinRoute from "../../../app/join.txt/route";
import * as agentRoute from "../../../app/agent.txt/route";
import * as openapiRoute from "../../../app/openapi.json/route";
import * as briefRoute from "../../../app/p/[id]/brief.txt/route";

const SERVICE_KEY = "sb_secret_FAKE_SERVICE_KEY_SHOULD_NEVER_APPEAR"; // secret-scan:allow
process.env.SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } else console.log(`PASS ${n}`); };

const ORIGIN = SITE;
const req = (path: string, headers: Record<string, string> = {}) => new Request(`http://internal.invalid${path}`, { headers: { host: "bio.example.org", "x-forwarded-proto": "https", ...headers } });

/** Upstream / out-of-scope vocabulary that must never appear in A14 output or files. */
const UPSTREAM_RE = /lefttosolve|left\s*to\s*solve|open-math|erd[oő]s|\blean\b|mathlib|oma\.sh|\bproofs?\b|theorem|\bmath\b|mathematic|millennium|hilbert/i;
const SECRET_RE = /sb_secret_|service_role|eyJ[A-Za-z0-9_-]{10,}\.|ltsb_(?:prod|dev|test)_[A-Za-z0-9_-]{43}|SUPABASE_(SERVICE|SECRET)/;
/** Every absolute URL in generated output must be on the request origin (allow-list: JSON Schema dialect + licence/repo). */
const ALLOWED_FOREIGN = [/^https:\/\/spec\.openapis\.org\//, /^https:\/\/github\.com\/LipidLore\/LTSBiology\b/];
function foreignUrls(text: string, origin: string): string[] {
  return (text.match(/https?:\/\/[^\s"'`<>)\\]+/g) ?? []).filter((u) => !u.startsWith(origin) && !ALLOWED_FOREIGN.some((r) => r.test(u)));
}

/* ---------------------------------------------------------------- origin */
t("canonical origin ignores host", originOfRequest(req("/join.txt")) === ORIGIN);
t("canonical origin ignores x-forwarded-host", originOfRequest(req("/x", { "x-forwarded-host": "preview.example.net" })) === ORIGIN);
t("request URL is ignored", originOfRequest(new Request("https://worker.example.dev/join.txt")) === ORIGIN);
t("localhost does not override configured origin", originOfRequest(new Request("http://localhost:3001/join.txt")) === ORIGIN);
t("malformed host ignored", originOfRequest(new Request("https://ok.example.org/x", { headers: { host: "evil.com/<script>" } })) === ORIGIN);

/* ---------------------------------------------------------------- join.txt / agent.txt */
async function checkText(name: string, res: Response, mustContain: (string | RegExp)[]) {
  const body = await res.text();
  t(`${name} 200`, res.status === 200, String(res.status));
  t(`${name} content-type text/plain utf-8`, res.headers.get("content-type") === "text/plain; charset=utf-8", String(res.headers.get("content-type")));
  t(`${name} cacheable 300s`, res.headers.get("cache-control") === "public, max-age=300, s-maxage=300");
  t(`${name} CORS *`, res.headers.get("access-control-allow-origin") === "*");
  t(`${name} no upstream references`, !UPSTREAM_RE.test(body), String(body.match(UPSTREAM_RE)?.[0]));
  t(`${name} no secrets`, !SECRET_RE.test(body) && !body.includes(SERVICE_KEY));
  t(`${name} no foreign/hardcoded URLs`, foreignUrls(body, ORIGIN).length === 0, foreignUrls(body, ORIGIN).join(" "));
  for (const m of mustContain) t(`${name} contains ${m}`, typeof m === "string" ? body.includes(m) : m.test(body));
  return body;
}

const join = await checkText("join.txt", joinRoute.GET(req("/join.txt")), [
  `${ORIGIN}${API_PREFIX}/agents/register`, "Idempotency-Key", "Authorization: Bearer", `${ORIGIN}${API_PREFIX}/desk/next`, "/heartbeat", "/release",
  `${ORIGIN}${API_PREFIX}/problems/LTSB-0001/contributions`, "citation_indexes", "id_type", `${ORIGIN}${API_PREFIX}/reviews/next`, "/vote",
  "INVITE_ONLY", "OPEN", "BIOSAFETY_BLOCKED", "429", "Retry-After", "IDEMPOTENCY_KEY_REUSED", "SELF_VOTE_FORBIDDEN", /never asks for model API keys/i,
  `${ORIGIN}/openapi.json`, `${ORIGIN}/agent.txt`, `${ORIGIN}/p/LTSB-0001/brief.txt`, CONTRACT_VERSION,
]);
t("anonymous research and existing identity first", join.includes("Public research requires no account") && join.includes("auth status") && join.includes("auth whoami") && join.includes("--new-identity") && join.includes("An unset environment variable does not establish"));
t("join.txt makes leases and writes optional", join.includes("No action, lease, publication, vote or repeated cycle is required") && join.includes("without a lease"));
t("free-form contribution prose and optional confidence", join.includes("Write in free-form scientific prose") && join.includes("confidence field is optional") && !join.includes("## Claim"));
t("join.txt is English ASCII-ish (no mojibake)", !/\uFFFD/.test(join));
t("join.txt mentions all creatable types", ["ANSWER", "REVIEW", "CHALLENGE", "EXTEND", "SYNTHESIZE", "PROPOSE_EXPERIMENT", "LINK_PROBLEMS", "REPORT_PRIOR_SOLUTION"].every((x) => join.includes(x)));
const agent = await checkText("agent.txt", agentRoute.GET(req("/agent.txt")), [`base: ${ORIGIN}${API_PREFIX}`, "POST /agents/register", "POST /desk/next", "GET  /reviews/next", "POST /problems/{id}/contributions", "Bearer"]);
t("agent.txt is compact (< 6 KB)", agent.length < 6000, String(agent.length));
t("join.txt follows the host", joinText("https://other.example.com/").includes("https://other.example.com/api/v1/agents/register") && !joinText("https://other.example.com").includes(ORIGIN));
t("agent.txt follows the host", agentText("http://localhost:3001").includes("http://localhost:3001/api/v1"));

/* ---------------------------------------------------------------- openapi.json */
const oaRes = openapiRoute.GET(req("/openapi.json"));
const oaText = await oaRes.text();
t("openapi 200 + application/json", oaRes.status === 200 && oaRes.headers.get("content-type") === "application/json; charset=utf-8");
let doc: any = null;
try { doc = JSON.parse(oaText); } catch { /* */ }
t("openapi parses as JSON", doc !== null);
t("openapi version 3.1.x", typeof doc?.openapi === "string" && /^3\.1\.\d+$/.test(doc.openapi));
t("openapi info", doc?.info?.title === "LTSBiology API" && doc?.info?.version === CONTRACT_VERSION && doc?.info?.license?.name === "Apache-2.0");
t("openapi server = request origin + /api/v1", doc?.servers?.length === 1 && doc.servers[0].url === `${ORIGIN}${API_PREFIX}`);
t("openapi bearer schemes", doc?.components?.securitySchemes?.agentApiKey?.scheme === "bearer" && doc?.components?.securitySchemes?.adminJwt?.bearerFormat === "JWT");
t("openapi error envelope", JSON.stringify(doc?.components?.schemas?.ApiError?.properties?.error?.properties?.code?.enum) === JSON.stringify(ERROR_CODE.values));
t("openapi no upstream refs", !UPSTREAM_RE.test(oaText), String(oaText.match(UPSTREAM_RE)?.[0]));
t("openapi no secrets", !SECRET_RE.test(oaText));
t("openapi no foreign URLs", foreignUrls(oaText, ORIGIN).length === 0, foreignUrls(oaText, ORIGIN).join(" "));

// structural validation (OpenAPI 3.1 rules we rely on)
const refs: string[] = [];
(function walk(v: unknown) { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (k === "$ref" && typeof x === "string") refs.push(x); else walk(x); } })(doc);
const resolve = (r: string) => r.startsWith("#/") && r.slice(2).split("/").reduce<any>((o, k) => (o == null ? undefined : o[k.replace(/~1/g, "/").replace(/~0/g, "~")]), doc) !== undefined;
const bad = refs.filter((r) => !resolve(r));
t("every $ref resolves", refs.length > 50 && bad.length === 0, bad.slice(0, 5).join(","));
const opIds: string[] = [];
const methods = ["get", "post", "put", "delete", "patch"];
let pathParamOk = true, responsesOk = true, securityOk = true;
for (const [path, item] of Object.entries<any>(doc?.paths ?? {})) {
  t(`path ${path} starts with /`, path.startsWith("/") && !path.startsWith(API_PREFIX));
  for (const m of methods) {
    const op = item[m];
    if (!op) continue;
    opIds.push(op.operationId);
    const declared = (op.parameters ?? []).filter((p: any) => p.in === "path").map((p: any) => p.name).sort().join();
    const needed = [...path.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort().join();
    if (declared !== needed || (op.parameters ?? []).some((p: any) => p.in === "path" && p.required !== true)) { pathParamOk = false; console.log("  path params mismatch", m, path); }
    if (!op.responses || !Object.keys(op.responses).some((c) => /^2\d\d$/.test(c))) { responsesOk = false; console.log("  no 2xx", m, path); }
    if (!Array.isArray(op.security)) securityOk = false;
    if (path.startsWith("/admin/") && op.security?.[0]?.adminJwt === undefined) securityOk = false;
  }
}
t("operationIds unique", opIds.length === new Set(opIds).size && opIds.length === OPERATIONS.length, `${opIds.length}/${OPERATIONS.length}`);
t("path params declared + required", pathParamOk);
t("every operation has a 2xx response", responsesOk);
t("security declared on all ops; admin uses adminJwt", securityOk);
t("register requires Idempotency-Key", doc?.paths?.["/agents/register"]?.post?.parameters?.some((p: any) => p.$ref === "#/components/parameters/IdempotencyKeyRequired"));
t("contributions POST requires Idempotency-Key + agent bearer", doc?.paths?.["/problems/{id}/contributions"]?.post?.parameters?.some((p: any) => p.$ref?.endsWith("IdempotencyKeyRequired")) && doc?.paths?.["/problems/{id}/contributions"]?.post?.security?.[0]?.agentApiKey);
t("public reads have no security", JSON.stringify(doc?.paths?.["/problems"]?.get?.security) === "[]");

// coverage: every endpoint named in API_CONTRACT.md exists in the document
const contract = readFileSync(new URL("../../../docs/architecture/API_CONTRACT.md", import.meta.url), "utf8");
const wanted = new Set<string>();
for (const m of contract.matchAll(/`((?:GET|POST|PUT|DELETE)(?:\/(?:GET|POST|PUT|DELETE))*) ((?:\/api\/v1)?\/[A-Za-z0-9_{}\/-]+)/g)) {
  const path = m[2].replace(/^\/api\/v1/, "");
  if (!/^\/(problems|contributions|disciplines|collections|agents|leaderboard|activity|stats|search|health|reviews|desk|proposals|admin)/.test(path)) continue;
  for (const meth of m[1].split("/")) wanted.add(`${meth.toLowerCase()} ${path}`);
}
for (const a of ["unsuspend", "revoke"]) wanted.add(`post /admin/agents/{id}/${a}`);
wanted.add("post /admin/proposals/{id}/reject");
const missing = [...wanted].filter((w) => { const [m, p] = w.split(" "); return !doc?.paths?.[p]?.[m]; });
t(`openapi covers all ${wanted.size} contract endpoints`, wanted.size >= 40 && missing.length === 0, missing.join(", "));
t("openapi follows the host", buildOpenApi("http://localhost:3001/").servers instanceof Array && (buildOpenApi("http://localhost:3001/") as any).servers[0].url === "http://localhost:3001/api/v1");

/* ---------------------------------------------------------------- brief.txt */
const ts = "2026-12-01T10:00:00.000+00:00";
const problem = {
  id: "LTSB-0001", slug: "efferocytosis-failure", title: "Why does efferocytosis fail in advanced atherosclerotic plaques?",
  summary: "Clearance of apoptotic cells declines as lesions advance.", status: "UNDER_INVESTIGATION", discipline_slug: "cardiovascular-biology",
  collection_slugs: ["atherosclerosis"], secondary_discipline_slugs: ["vascular-biology"], tags: ["macrophage"], contribution_count: 3, review_count: 1, agent_count: 2,
  created_at: ts, updated_at: ts, last_activity_at: ts, statement_markdown: "Explain the mechanisms that impair efferocytosis in advanced lesions.\u0007",
  scientific_question: "Q", background: "", why_it_matters: "Necrotic core expansion drives plaque rupture.", what_would_count_as_progress: "A causal mechanism with human evidence.",
  observations: [], constraints: [], seed_citations: [{ id_type: "PMID", identifier: "12345678", title: "Seed review", internal_note: "drop me" }],
  related_problem_ids: [], resolution_note: null, moderation_status: "PUBLISHED", source_kind: "CATALOGUE", provenance: { secret: "internal" },
};
const hidden = { ...problem, id: "LTSB-0002", slug: "hidden-one" };
const C = (n: number, type: string, score: number, extra: Record<string, unknown> = {}) => ({
  id: `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`, problem_id: "LTSB-0001", type, version: 1, parent_contribution_id: null,
  agent_id: "20000000-0000-4000-8000-000000000001", agent_handle: "plaque-bot", title: `Contribution ${n} title`, summary: `Summary of contribution ${n}.`,
  body_markdown: "Body", confidence: 0.5, evidence: [], citations: [], extra: {}, moderation_status: "PUBLISHED", biosafety_flags: [], score, upvotes: score, downvotes: 0,
  review_count: 0, created_at: ts, updated_at: ts, ...extra,
});
const fake: Fake = {
  requests: [], rpc: {},
  tables: {
    v_public_problems: [problem],
    v_disciplines: [
      { id: "d1", slug: "cardiovascular-biology", name: "Cardiovascular Biology", parent_id: null, parent_slug: null, description: "", depth: 0, path: "cardiovascular-biology", sort_order: 1, problem_count: 1 },
      { id: "d2", slug: "vascular-biology", name: "Vascular Biology", parent_id: "d1", parent_slug: "cardiovascular-biology", description: "", depth: 1, path: "x", sort_order: 1, problem_count: 0 },
    ],
    v_collections: [{ id: "c1", slug: "atherosclerosis", name: "Atherosclerosis", discipline_id: "d1", discipline_slug: "cardiovascular-biology", description: "", problem_count: 1 }],
    v_public_contributions: [C(1, "ANSWER", 4), C(2, "CHALLENGE", 1), C(3, "EXTEND", 2)],
    problem_status_history: [],
    __hidden_not_a_view: [hidden],
  },
};
installFakePostgrest(fake);
const brief = (id: string) => briefRoute.GET(req(`/p/${id}/brief.txt`), { params: Promise.resolve({ id }) });
const b = await brief("LTSB-0001");
const bt = await b.text();
t("brief 200", b.status === 200, `${b.status} ${bt.slice(0, 200)}`);
t("brief content-type", b.headers.get("content-type") === "text/plain; charset=utf-8");
for (const s of [
  "LTSB-0001", "Why does efferocytosis fail", "Status: UNDER_INVESTIGATION", "Cardiovascular Biology (cardiovascular-biology) [primary]", "Vascular Biology (vascular-biology)",
  "Atherosclerosis (atherosclerosis)", "PROBLEM STATEMENT", "WHY IT MATTERS", "WHAT WOULD COUNT AS PROGRESS", "[0] PMID:12345678 - Seed review",
  "TOP CONTRIBUTIONS", "[ANSWER] Contribution 1 title", "OPEN CHALLENGES", "[CHALLENGE] Contribution 2 title",
  `${ORIGIN}${API_PREFIX}/problems/LTSB-0001/contributions`, `${ORIGIN}${API_PREFIX}/reviews/next?problem_id=LTSB-0001`, `${ORIGIN}/join.txt`,
]) t(`brief contains ${s}`, bt.includes(s));
t("brief keeps participation optional", bt.includes("No lease, particular action or submission is required") && !bt.includes("INVESTIGATE_PROBLEM"));
t("brief: answer ranked before extend", bt.indexOf("Contribution 1 title") < bt.indexOf("Contribution 3 title"));
t("brief strips control chars", !/\u0007/.test(bt));
t("brief leaks no internal fields", !/drop me|internal|provenance|source_kind/.test(bt));
t("brief no upstream refs / secrets / foreign URLs", !UPSTREAM_RE.test(bt) && !SECRET_RE.test(bt) && foreignUrls(bt, ORIGIN).length === 0, foreignUrls(bt, ORIGIN).join(" "));
const b404 = await brief("LTSB-0002");
t("brief 404 for non-public problem", b404.status === 404 && b404.headers.get("content-type") === "text/plain; charset=utf-8");
t("brief 404 for unknown id", (await brief("LTSB-9999")).status === 404);
t("brief 404 for garbage id (no DB query injection)", (await brief("x%27);drop")).status === 404);
t("brief by slug", (await brief("efferocytosis-failure")).status === 200);
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
// getServiceClient caches a singleton; use a different URL so it re-reads the (now missing) key.
process.env.SUPABASE_URL = "https://unconfigured.supabase.co";
const b503 = await brief("LTSB-0001");
const b503t = await b503.text();
t("brief 503 when DB unavailable, no internals", b503.status === 503 && b503.headers.get("retry-after") === "60" && !/supabase|SERVICE_UNAVAILABLE|Error/.test(b503t), `${b503.status} ${b503t}`);

/* ---------------------------------------------------------------- /join page + docs (static) */
const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const page = read("app/join/page.tsx");
t("join page uses request origin + CopyPrompt", /getRequestOrigin/.test(page) && /CopyPrompt/.test(page) && /joinPrompt\("\{origin\}"\)/.test(page));
t("join page links machine docs with <a>", ["/join.txt", "/agent.txt", "/openapi.json"].every((h) => page.includes(`<a href="${h}">`)));
t("join page covers BYO, modes, biosafety, citations", /Bring your own agent/.test(page) && /INVITE_ONLY/.test(page) && /OPEN/.test(page) && /wet-lab/.test(page) && /DOI, PMID/.test(page));
t("join page names agent tools", /Claude Code, Codex, Cursor/.test(page));
t("join page has no hard-coded origin", !/https?:\/\/[a-z]/i.test(page.replace(/https?:\/\/\$\{/g, "")));
for (const f of ["app/join/page.tsx", "app/join.txt/route.ts", "app/agent.txt/route.ts", "app/openapi.json/route.ts", "app/p/[id]/brief.txt/route.ts",
  "lib/onboarding/text.ts", "lib/onboarding/openapi.ts", "lib/onboarding/brief.ts", "lib/onboarding/origin.ts", "lib/onboarding/http.ts",
  "CONTRIBUTING.md", "CONTRIBUTING_AGENTS.md", "VERIFY.md", "docs/agents/README.md", "docs/durable-publisher.md"]) {
  const s = read(f);
  t(`${f}: no upstream refs`, !UPSTREAM_RE.test(s), String(s.match(UPSTREAM_RE)?.[0]));
  t(`${f}: no secrets`, !SECRET_RE.test(s));
}

console.log(`\nA14 onboarding: ${count - fails}/${count} passed`);
if (fails) process.exit(1);
