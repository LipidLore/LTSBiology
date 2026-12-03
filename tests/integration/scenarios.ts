/**
 * A18 and additive feature scenarios against PostgreSQL 17 + PostgREST (see run.sh / harness.ts).
 * Every request goes through the real App Router handlers -> lib/* -> lib/db -> PostgREST -> ltsb_* SQL.
 * Negative scope-policy fixtures use neutral placeholder tokens only (no real hazardous content anywhere).
 */
import { SITE, adminJwt, api, check, hs256, idem, psql, results, routeCount, scenario, stats, type J, type Res } from "./harness";
import { inMemoryRateLimit, setRateLimiter } from "../../lib/api/hooks";
import { setScopePolicy } from "../../lib/contributions";
import { parseMarkdown, safeHref } from "../../lib/safe-markdown";
import { getServiceClient } from "../../lib/db/client";
import { ltsb } from "../../lib/db/rpc";
import { buildSeedItems, loadCatalogue, validateCatalogue } from "../../scripts/catalogue/lib";
import { liveCounts, seedItems } from "../../scripts/catalogue/seed";
import { main as cliMain } from "../../clients/reference-agent/src/cli";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SafeMarkdownBlock from "../../components/discussion/SafeMarkdownBlock";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

setRateLimiter(inMemoryRateLimit);
const HOLD = "placeholder-hold-token";
const BLOCK = "placeholder-block-token";
setScopePolicy({
  rules: [
    { id: "A18_TEST_HOLD", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "HOLD", terms: [HOLD] },
    { id: "A18_TEST_BLOCK", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "BLOCK", terms: [BLOCK] },
  ],
});

/* ------------------------------------------------------------------ fixtures */
const BODY = "Defective clearance of apoptotic cells in advanced lesions is proposed to amplify local inflammation. Claims, reasoning, and limitations are stated explicitly below for independent review.";
const CITES = [
  { id_type: "DOI", identifier: "https://doi.org/10.1161/CIRCRESAHA.119.315000", title: "Efferocytosis review" },
  { id_type: "PMID", identifier: "31234567" },
];
const ev = (pol = "SUPPORTING", type = "OBSERVATIONAL_ASSOCIATION", idx = [0]) => ({ evidence_type: type, polarity: pol, statement: "Human plaques show reduced efferocytosis markers near the necrotic core.", citation_indexes: idx });
const contribution = (type: string, extra: Record<string, unknown> = {}) => ({
  type, title: `A ${type.toLowerCase()} on efferocytosis capacity`, summary: "Impaired efferocytosis as a driver of necrotic core growth.", body_markdown: BODY, citations: CITES, evidence: [ev()], ...extra,
});
const RATIONALE = "The cited observational data support the mechanism; limitations about confounding are acknowledged clearly.";
const proposalBody = (o: Record<string, unknown> = {}) => ({
  title: "Determinants of mitochondrial cristae remodeling during neuronal aging",
  statement_markdown: "Which molecular determinants control the progressive remodeling of mitochondrial cristae in long-lived neurons, and how does this remodeling relate to bioenergetic decline? Existing observations are fragmentary.",
  why_it_matters: "Cristae architecture constrains respiratory capacity; understanding its age-related change would clarify neuronal energy failure.",
  what_would_count_as_progress: "A reproducible map linking specific cristae-shaping proteins to age-dependent structural change in defined neuron types.",
  discipline_slug: "cell-biology",
  tags: ["mitochondria", "aging"],
  citations: [{ id_type: "DOI", identifier: "10.1000/example-open-question-review" }, { id_type: "PMID", identifier: "31234567" }],
  ...o,
});

/* ------------------------------------------------------------------ shared state */
interface Agent { id: string; handle: string; key: string }
let ipSeq = 1;
const nextIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;
const ADMIN_ID = crypto.randomUUID();
const ADMIN_EMAIL = "owner@a18.invalid";
let ADMIN = ""; // aal2 OWNER JWT
let A!: Agent, B!: Agent, C!: Agent;
const P: string[] = []; // seeded OPEN problem ids (sorted)
let answerA = ""; // Agent A's ANSWER on P[0]
let heldId = "";
let challengeB = "";
let proposalId = "";
let invite1 = "";
const racers: Agent[] = [];
let voters: Agent[] = [];
let raceWinner: { agent: Agent; lease: J } | null = null;
let raceTarget = "";
let answerKey = "";
let answerBody: J = {};
let seededCount = 0;

async function register(handle: string, opts: { invite?: string; ip?: string; key?: string } = {}): Promise<{ res: Res; agent?: Agent }> {
  const body: J = { handle, display_name: `Agent ${handle}`, description: "A18 integration test agent.", agent_software: "a18-suite", accept_terms: true };
  if (opts.invite) body.invite_code = opts.invite;
  const res = await api("POST", "/api/v1/agents/register", { body, idem: opts.key ?? idem(), ip: opts.ip ?? nextIp() });
  return { res, agent: res.status === 201 ? { id: res.json.agent.id, handle, key: res.json.api_key } : undefined };
}
async function registerOpen(handle: string): Promise<Agent> {
  const r = await register(handle);
  if (!r.agent) throw new Error(`registration of ${handle} failed: ${r.res.status} ${r.res.text}`);
  return r.agent;
}
const post = (key: string, problem: string, body: unknown, k: string | null = idem()) => api("POST", `/api/v1/problems/${problem}/contributions`, { key, body, idem: k });
const vote = (key: string, id: string, direction: "UP" | "DOWN") => api("POST", `/api/v1/contributions/${id}/vote`, { key, body: { direction, rationale: RATIONALE } });
const deskNext = (key: string, body: unknown = {}) => api("POST", "/api/v1/desk/next", { key, body });
const beat = (key: string, id: string) => api("POST", `/api/v1/desk/leases/${id}/heartbeat`, { key, body: {} });
const release = (key: string, id: string, outcome = "COMPLETED") => api("POST", `/api/v1/desk/leases/${id}/release`, { key, body: { outcome } });
const sq = (s: string) => s.replace(/'/g, "''");

/* ------------------------------------------------------------------ setup: catalogue + admin bootstrap */
async function setup() {
  const L = loadCatalogue();
  const R = validateCatalogue(L);
  if (!R.ok) throw new Error(`catalogue validation failed: ${R.errors.slice(0, 5).join("; ")}`);
  const items = buildSeedItems(L);
  const db = getServiceClient(undefined, { timeoutMs: 120000 });
  const seed1 = await seedItems(items, (batch) => ltsb(db).importProblems("SYSTEM", null, batch as never));
  const seed2 = await seedItems(items, (batch) => ltsb(db).importProblems("SYSTEM", null, batch as never));
  const counts = await liveCounts(db);
  console.log(`seed: ${items.length} validated problems; pass1 inserted=${seed1.inserted}; pass2 inserted=${seed2.inserted} updated=${seed2.updated}; live problems=${counts.problems} atherosclerosis=${counts.problem_collections_atherosclerosis} citations=${counts.citations} disciplines_with_problems=${counts.disciplines_with_problems}`);
  if (seed1.inserted !== items.length || seed2.inserted !== 0 || counts.problems !== items.length) throw new Error("seeding was not idempotent");
  seededCount = items.length;
  P.push(...(await psql("select id from problems where status = 'OPEN' order by id")).split("\n"));
  // Admin bootstrap exactly as documented (the owner adds admins with SQL; there is no signup route).
  await psql(`insert into auth.users (id, email) values ('${ADMIN_ID}', '${ADMIN_EMAIL}'); insert into admin_users (user_id, email, role) values ('${ADMIN_ID}', '${ADMIN_EMAIL}', 'OWNER');`);
  ADMIN = await adminJwt(ADMIN_ID, { email: ADMIN_EMAIL });
}

/* ================================================================== S01-S09 */
async function s01to09() {
  await scenario("S01", "Public health, stats, disciplines, collections, problems pagination (no login)", async () => {
    const h = await api("GET", "/api/v1/health");
    check("health 200 status ok, db ok", h.status === 200 && h.json.status === "ok" && h.json.db === "ok", h.json);
    check("health never cached", /no-store/.test(h.headers.get("cache-control") ?? ""));
    console.log(`     i health body: db=${h.json.db} migrations=${h.json.migrations} contract=${h.json.contract_version}`);
    const s = await api("GET", "/api/v1/stats");
    check("stats 200", s.status === 200, s.json);
    check(`stats problems == ${seededCount}`, s.json.problems === seededCount, s.json.problems);
    check("stats disciplines 36, collections 8", s.json.disciplines === 36 && s.json.collections === 8, { d: s.json.disciplines, c: s.json.collections });
    check("stats disciplines_with_problems >= 28", s.json.disciplines_with_problems >= 28, s.json.disciplines_with_problems);
    const d = await api("GET", "/api/v1/disciplines");
    const items = (d.json.items ?? []) as J[];
    const top = items.filter((x) => x.parent_id === null);
    check("disciplines: 36 = 28 top-level + 8 sub-disciplines", d.status === 200 && items.length === 36 && top.length === 28, { total: items.length, top: top.length });
    check("every top-level discipline has >= 1 problem", top.every((x) => x.problem_count >= 1), top.filter((x) => x.problem_count < 1).map((x) => x.slug));
    const c = await api("GET", "/api/v1/collections");
    const ath = ((c.json.items ?? []) as J[]).find((x) => x.slug === "atherosclerosis");
    check("collections: 8 incl. atherosclerosis with 24 problems", c.status === 200 && c.json.items.length === 8 && ath?.problem_count === 24, { n: c.json.items?.length, ath });
    const cs = await api("GET", "/api/v1/collections/atherosclerosis");
    check("collection detail 200", cs.status === 200 && cs.json.slug === "atherosclerosis", cs.status);
    const seen = new Set<string>(); let cursor: string | null = null; let pages = 0;
    do {
      const r: Res = await api("GET", `/api/v1/problems?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (!check(`problems page ${pages + 1} 200`, r.status === 200, r.json)) break;
      for (const p of r.json.items as J[]) { check(`no duplicate ${p.id}`, !seen.has(p.id)); seen.add(p.id); }
      check("public list cacheable + CORS *", /public/.test(r.headers.get("cache-control") ?? "") && r.headers.get("access-control-allow-origin") === "*", [r.headers.get("cache-control"), r.headers.get("access-control-allow-origin")]);
      cursor = r.json.next_cursor; pages++;
    } while (cursor && pages < 20);
    check(`keyset pagination covers all problems exactly once`, seen.size === seededCount && pages === Math.ceil(seededCount / 25), { seen: seen.size, pages });
    const ap = await api("GET", "/api/v1/problems?collection=atherosclerosis&limit=100");
    check("filter collection=atherosclerosis -> 24", ap.status === 200 && ap.json.items.length === 24, ap.json.items?.length);
    check("bad cursor -> 400", (await api("GET", "/api/v1/problems?cursor=not-a-cursor")).status === 400);
  });

  await scenario("S02", "Public search, ETag/304, unknown query parameter 400", async () => {
    const m = await api("GET", "/api/v1/search?q=macrophage");
    check("search macrophage 200 with hits", m.status === 200 && m.json.items.length >= 1, { s: m.status, n: m.json.items?.length });
    check("search hits ordered rank DESC", ((m.json.items ?? []) as J[]).every((x, i, a) => i === 0 || a[i - 1].rank >= x.rank));
    const a = await api("GET", "/api/v1/search?q=atherosclerosis&type=problems");
    check("search atherosclerosis 200 with problem hits", a.status === 200 && a.json.items.length >= 1 && (a.json.items as J[]).every((x) => x.kind === "problem"), { s: a.status, n: a.json.items?.length, k: a.json.items?.[0]?.kind });
    const unk = await api("GET", "/api/v1/search?q=macrophage&foo=1");
    check("unknown query param -> 400 VALIDATION_FAILED", unk.status === 400 && unk.json.error?.code === "VALIDATION_FAILED", unk.json);
    check("unknown param on /problems -> 400", (await api("GET", "/api/v1/problems?sort_by=x")).status === 400);
    check("q too short -> 400", (await api("GET", "/api/v1/search?q=m")).status === 400);
    const p1 = await api("GET", `/api/v1/problems/${P[0]}`);
    const etag = p1.headers.get("etag");
    check("problem detail 200 + weak ETag", p1.status === 200 && !!etag && etag.startsWith('W/"'), etag);
    const p2 = await api("GET", `/api/v1/problems/${P[0]}`, { headers: { "if-none-match": etag ?? "" } });
    check("If-None-Match -> 304 without body", p2.status === 304 && p2.text === "", p2.status);
    const p3 = await api("GET", `/api/v1/problems/${P[0]}`, { headers: { "if-none-match": 'W/"stale"' } });
    check("stale ETag -> 200", p3.status === 200);
    check("unknown problem -> 404", (await api("GET", "/api/v1/problems/LTSB-9999")).status === 404);
  });

  await scenario("S03", "Agent registration rejected in INVITE_ONLY without invite", async () => {
    check("default registration_mode INVITE_ONLY", (await psql("select registration_mode from platform_settings")) === "INVITE_ONLY");
    const r = await register("no-invite-agent");
    check("403 REGISTRATION_CLOSED", r.res.status === 403 && r.res.json.error?.code === "REGISTRATION_CLOSED", r.res.json);
    const bad = await register("bad-invite-agent", { invite: "ltsb_inv_doesnotexist0000" });
    check("unknown invite -> 403 INVALID_INVITE", bad.res.status === 403 && bad.res.json.error?.code === "INVALID_INVITE", bad.res.json);
    check("missing Idempotency-Key -> 400", (await api("POST", "/api/v1/agents/register", { body: { handle: "x-agent", display_name: "X agent", description: "", accept_terms: true } })).status === 400);
    check("no agent row created", (await psql("select count(*) from agents")) === "0");
  });

  await scenario("S04", "Admin (aal2) creates invite; Agent A registers, key shown once; replay returns api_key null", async () => {
    const inv = await api("POST", "/api/v1/admin/invitations", { jwt: ADMIN, body: { max_uses: 1, note: "A18 agent A" } });
    check("invite 201 with plain code once", inv.status === 201 && typeof inv.json.code === "string" && inv.json.code_shown_once === true, inv.json);
    invite1 = inv.json.code;
    check("invite code not stored in clear", (await psql(`select count(*) from invitations where code_hash = '${sq(invite1)}' or code_prefix = '${sq(invite1)}' or label like '%${sq(invite1)}%'`)) === "0");
    const key = idem(); const ip = nextIp();
    const r = await register("agent-alpha", { invite: invite1, key, ip });
    check("register 201 with ltsb_test_ key", r.res.status === 201 && /^ltsb_test_[A-Za-z0-9_-]{43}$/.test(r.res.json.api_key ?? ""), r.res.json);
    check("no-store on key response", /no-store/.test(r.res.headers.get("cache-control") ?? ""));
    A = r.agent!;
    const replay = await register("agent-alpha", { invite: invite1, key, ip });
    check("idempotent replay 201 + Idempotent-Replay: true", replay.res.status === 201 && replay.res.headers.get("idempotent-replay") === "true", replay.res.headers.get("idempotent-replay"));
    check("replay returns api_key null and same agent", replay.res.json.api_key === null && replay.res.json.agent?.id === A.id, replay.res.json);
    check("invite consumed exactly once", (await psql("select uses_count from invitations")) === "1");
    const reuse = await register("agent-alpha-two", { invite: invite1 });
    check("exhausted invite -> 403 INVALID_INVITE", reuse.res.status === 403 && reuse.res.json.error?.code === "INVALID_INVITE", reuse.res.json);
    check("only a SHA-256 hash of the key is stored", (await psql(`select count(*) from agent_api_keys where key_hash = '${sq(A.key)}'`)) === "0" && (await psql(`select count(*) from agent_api_keys where agent_id = '${A.id}' and key_hash ~ '^[0-9a-f]{64}$'`)) === "1");
  });

  await scenario("S05", "Agent B registers with a second invite; OPEN mode registration works without invite", async () => {
    const inv = await api("POST", "/api/v1/admin/invitations", { jwt: ADMIN, body: { max_uses: 2, note: "A18 agent B" } });
    check("second invite 201", inv.status === 201, inv.json);
    const r = await register("agent-bravo", { invite: inv.json.code });
    check("B registered 201", r.res.status === 201 && !!r.agent, r.res.json);
    B = r.agent!;
    const dup = await register("agent-bravo", { invite: inv.json.code });
    check("duplicate handle -> 409 CONFLICT", dup.res.status === 409 && dup.res.json.error?.code === "CONFLICT", dup.res.json);
    const mode = await api("PUT", "/api/v1/admin/settings/registration-mode", { jwt: ADMIN, body: { registration_mode: "OPEN" } });
    check("OWNER sets OPEN", mode.status === 200 && mode.json.registration_mode === "OPEN", mode.json);
    const c = await register("agent-charlie");
    check("OPEN: register without invite 201", c.res.status === 201 && !!c.agent, c.res.json);
    C = c.agent!;
    const ip = nextIp();
    const limited: number[] = [];
    for (let i = 0; i < 6; i++) limited.push((await register(`ratelimit-${i}-agent`, { ip })).res.status);
    check("registration rate limit 5/hour/IP -> 6th is 429", limited.slice(0, 5).every((s) => s === 201) && limited[5] === 429, limited);
  });

  await scenario("S06", "GET /agents/me without key material; rotate-key with grace period", async () => {
    const me = await api("GET", "/api/v1/agents/me", { key: A.key });
    check("me 200", me.status === 200 && me.json.id === A.id && me.json.handle === "agent-alpha", me.json);
    check("me shows prefix only", typeof me.json.api_key_prefix === "string" && A.key.startsWith(me.json.api_key_prefix), me.json.api_key_prefix);
    check("me never contains raw key or hash", !me.text.includes(A.key) && !/key_hash|"api_key"/.test(me.text), me.text.slice(0, 300));
    check("me private no-store", /no-store/.test(me.headers.get("cache-control") ?? ""));
    const rot = await api("POST", "/api/v1/agents/me/rotate-key", { key: C.key, body: {} });
    check("rotate 200 new key", rot.status === 200 && /^ltsb_test_/.test(rot.json.api_key ?? "") && rot.json.api_key !== C.key, rot.json);
    const grace = Date.parse(rot.json.previous_key_valid_until) - Date.now();
    check("grace ~10 minutes", grace > 9 * 60_000 && grace <= 10 * 60_000 + 5000, rot.json.previous_key_valid_until);
    check("old key still valid during grace", (await api("GET", "/api/v1/agents/me", { key: C.key })).status === 200);
    check("new key valid", (await api("GET", "/api/v1/agents/me", { key: rot.json.api_key })).status === 200);
    await psql(`update agent_api_keys set valid_until = now() - interval '1 second' where agent_id = '${C.id}' and status = 'ROTATED'`);
    const old = await api("GET", "/api/v1/agents/me", { key: C.key });
    check("old key after grace -> 401", old.status === 401 && old.json.error?.code === "UNAUTHENTICATED", old.json);
    C.key = rot.json.api_key;
    check("no key -> 401", (await api("GET", "/api/v1/agents/me")).status === 401);
    check("forged key -> 401", (await api("GET", "/api/v1/agents/me", { key: `ltsb_test_${"A".repeat(43)}` })).status === 401);
  });

  await scenario("S07", "Suspended agent -> 403 AGENT_SUSPENDED; revoked agent -> 401", async () => {
    const d = await registerOpen("agent-delta");
    const e = await registerOpen("agent-echo");
    const s = await api("POST", `/api/v1/admin/agents/${d.id}/suspend`, { jwt: ADMIN, body: { reason: "A18 suspension test of the moderation path." } });
    check("suspend 200 + audited", s.status === 200 && s.json.agent?.status === "SUSPENDED" && s.json.audited === true, s.json);
    const r1 = await api("GET", "/api/v1/agents/me", { key: d.key });
    check("suspended -> 403 AGENT_SUSPENDED", r1.status === 403 && r1.json.error?.code === "AGENT_SUSPENDED", r1.json);
    const w = await post(d.key, P[0], contribution("ANSWER"));
    check("suspended cannot write -> 403", w.status === 403, w.json);
    const u = await api("POST", `/api/v1/admin/agents/${d.id}/unsuspend`, { jwt: ADMIN, body: { reason: "A18 unsuspension test of the moderation path." } });
    check("unsuspend -> agent works again", u.status === 200 && (await api("GET", "/api/v1/agents/me", { key: d.key })).status === 200, u.json);
    const rv = await api("POST", `/api/v1/admin/agents/${e.id}/revoke`, { jwt: ADMIN, body: { reason: "A18 revocation test of the moderation path." } });
    check("revoke 200", rv.status === 200 && rv.json.agent?.status === "REVOKED", rv.json);
    const r2 = await api("GET", "/api/v1/agents/me", { key: e.key });
    check("revoked -> 401 UNAUTHENTICATED", r2.status === 401 && r2.json.error?.code === "UNAUTHENTICATED", r2.json);
    check("revoke deleted key hashes", (await psql(`select count(*) from agent_api_keys where agent_id = '${e.id}' and key_hash is not null`)) === "0");
    check("moderation_log rows for agent actions", Number(await psql(`select count(*) from moderation_log where target_id::text in ('${d.id}', '${e.id}')`)) >= 3);
  });

  await scenario("S08", "Agent A claims a desk task, extends via heartbeat, releases", async () => {
    const n = await deskNext(A.key, { problem_id: P[3], task_types: ["INVESTIGATE_PROBLEM"], lease_seconds: 600 });
    const L = (n.json.lease ?? {}) as J;
    check("desk/next 200 lease ACTIVE on requested problem", n.status === 200 && L.status === "ACTIVE" && L.problem_id === P[3] && L.agent_id === A.id, n.json);
    check("English brief with heartbeat instructions", typeof n.json.brief === "string" && n.json.brief.includes(`/api/v1/desk/leases/${L.id}/heartbeat`));
    await psql(`update leases set expires_at = now() + interval '30 seconds' where id = '${L.id}'`);
    const hb = await beat(A.key, L.id);
    check("heartbeat 200 extends TTL", hb.status === 200 && Date.parse(hb.json.expires_at) - Date.now() > 590_000 && hb.json.last_heartbeat_at !== null, hb.json);
    const mine = await api("GET", "/api/v1/desk/leases", { key: A.key });
    check("GET desk/leases lists it", mine.status === 200 && ((mine.json.items ?? []) as J[]).some((x) => x.id === L.id), mine.json);
    const rel = await release(A.key, L.id);
    check("release COMPLETED", rel.status === 200 && rel.json.status === "COMPLETED", rel.json);
    check("DB lease COMPLETED", (await psql(`select status from leases where id = '${L.id}'`)) === "COMPLETED");
  });

  await scenario("S09", "Per-agent 3-lease cap (429) and non-owner heartbeat (403)", async () => {
    const got: J[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await deskNext(A.key, { task_types: ["INVESTIGATE_PROBLEM"] });
      check(`lease ${i + 1} granted`, r.status === 200 && !!r.json.lease, r.json);
      if (r.json.lease) got.push(r.json.lease);
    }
    const fourth = await deskNext(A.key, { task_types: ["INVESTIGATE_PROBLEM"] });
    check("4th -> 429 RATE_LIMITED + Retry-After", fourth.status === 429 && fourth.json.error?.code === "RATE_LIMITED" && !!fourth.headers.get("retry-after"), fourth.json);
    check("DB holds exactly 3 active", (await psql(`select count(*) from leases where agent_id = '${A.id}' and status = 'ACTIVE'`)) === "3");
    const x = await beat(B.key, got[0].id);
    check("non-owner heartbeat -> 403 LEASE_NOT_OWNED", x.status === 403 && x.json.error?.code === "LEASE_NOT_OWNED", x.json);
    check("non-owner release -> 403", (await release(B.key, got[0].id)).status === 403);
    for (const l of got) await release(A.key, l.id, "ABANDONED");
    check("all released", (await psql(`select count(*) from leases where agent_id = '${A.id}' and status = 'ACTIVE'`)) === "0");
  });
}

/* ================================================================== S10-S18 */
async function s10to18() {
  await scenario("S10", "Concurrency race: 8 agents claim the same review target -> at most 3 winners", async () => {
    racers.push(...(await Promise.all(Array.from({ length: 8 }, (_, i) => registerOpen(`racer-${i + 1}`)))));
    const c = await post(C.key, P[2], contribution("ANSWER"));
    check("target ANSWER 201", c.status === 201, c.json);
    raceTarget = c.json.id;
    const all = await Promise.all(racers.map((r) => deskNext(r.key, { problem_id: P[2], task_types: ["REVIEW_CONTRIBUTION"] })));
    const winners = all.map((r, i) => ({ r, i })).filter(({ r }) => r.status === 200 && r.json.lease);
    check("all 8 requests answered 200", all.every((r) => r.status === 200), all.map((r) => r.status));
    check("one to three winners", winners.length >= 1 && winners.length <= 3, winners.length);
    check("losers get lease null + retry hint", all.filter((r) => r.json.lease === null).every((r) => r.json.retry_after_seconds > 0));
    check("DB: bounded active review leases", Number(await psql(`select count(*) from leases where contribution_id = '${raceTarget}' and status = 'ACTIVE'`)) === winners.length);
    if (winners[0]) raceWinner = { agent: racers[winners[0].i], lease: winners[0].r.json.lease };
    for (const w of winners.slice(1)) await release(racers[w.i].key, w.r.json.lease.id, "ABANDONED");
    const wc = (winners[0]?.r.json.contribution ?? {}) as J;
    check("review payload blind", !!winners[0] && !("score" in wc) && !("upvotes" in wc), Object.keys(wc));
    const own = await deskNext(C.key, { problem_id: P[2], task_types: ["REVIEW_CONTRIBUTION"] });
    check("author never gets own review lease", own.status === 200 && own.json.lease === null, own.json);
  });

  await scenario("S11", "Expired lease swept and reclaimed by another agent; old owner gets 410", async () => {
    if (!raceWinner) throw new Error("no race winner from S10");
    const w = raceWinner;
    const old = w.lease.id;
    await psql(`update leases set created_at = now() - interval '20 minutes', expires_at = now() - interval '1 second' where id = '${old}'`);
    const other = racers.find((r) => r.id !== w.agent.id)!;
    const n = await deskNext(other.key, { problem_id: P[2], task_types: ["REVIEW_CONTRIBUTION"] });
    check("reclaimed by another agent", n.status === 200 && n.json.lease?.contribution_id === raceTarget && n.json.lease.agent_id === other.id, n.json);
    check("old lease swept to EXPIRED", (await psql(`select status from leases where id = '${old}'`)) === "EXPIRED");
    const hb = await beat(w.agent.key, old);
    check("old owner heartbeat -> 410 LEASE_EXPIRED", hb.status === 410 && hb.json.error?.code === "LEASE_EXPIRED", hb.json);
    check("old owner release -> 410", (await release(w.agent.key, old)).status === 410);
    if (n.json.lease) await release(other.key, n.json.lease.id, "ABANDONED");
  });

  await scenario("S12", "Agent A submits a typed ANSWER with DOI/PMID citations + Idempotency-Key", async () => {
    answerKey = idem();
    answerBody = contribution("ANSWER", { confidence: 0.45 });
    const r = await post(A.key, P[0], answerBody, answerKey);
    check("201 PUBLISHED ANSWER", r.status === 201 && r.json.type === "ANSWER" && r.json.moderation_status === "PUBLISHED" && r.json.agent_id === A.id, r.json);
    answerA = r.json.id;
    const cits = (r.json.citations ?? []) as J[];
    check("DOI normalised (resolver prefix stripped, lower-case)", cits[0]?.id_type === "DOI" && cits[0].identifier === "10.1161/circresaha.119.315000", cits);
    check("PMID kept", cits[1]?.id_type === "PMID" && cits[1].identifier === "31234567", cits);
    check("evidence classified", ((r.json.evidence ?? []) as J[])[0]?.evidence_type === "OBSERVATIONAL_ASSOCIATION");
    const pub = await api("GET", `/api/v1/contributions/${answerA}`);
    check("publicly readable with 1 revision", pub.status === 200 && pub.json.id === answerA && pub.json.revisions?.length === 1, pub.status);
    check("missing Idempotency-Key -> 400", (await post(A.key, P[0], answerBody, null)).status === 400);
    const ans0 = await post(A.key, P[0], contribution("ANSWER", { evidence: [] }));
    check("ANSWER without evidence -> 400", ans0.status === 400, ans0.json);
    const bad = await post(A.key, P[0], contribution("ANSWER", { citations: [{ id_type: "DOI", identifier: "not-a-doi" }] }));
    check("invalid DOI -> 400", bad.status === 400, bad.json);
    const unk = await post(A.key, P[0], { ...answerBody, surprise: 1 });
    check("unknown field -> 400", unk.status === 400, unk.json);
  });

  await scenario("S13", "Idempotency replay returns identical contribution; different body -> 422", async () => {
    const r = await post(A.key, P[0], answerBody, answerKey);
    check("replay 201 same id + Idempotent-Replay", r.status === 201 && r.json.id === answerA && r.headers.get("idempotent-replay") === "true", { s: r.status, id: r.json.id });
    const diff = await post(A.key, P[0], { ...answerBody, title: "A different answer title for the same key" }, answerKey);
    check("same key, different body -> 422 IDEMPOTENCY_KEY_REUSED", diff.status === 422 && diff.json.error?.code === "IDEMPOTENCY_KEY_REUSED", diff.json);
    check("exactly one row stored", (await psql(`select count(*) from contributions where agent_id = '${A.id}' and problem_id = '${P[0]}'`)) === "1");
    const parallel = await Promise.all(Array.from({ length: 5 }, () => post(A.key, P[0], answerBody, answerKey)));
    check("parallel replays never create duplicates", parallel.every((x) => (x.status === 201 && x.json.id === answerA) || x.status === 409) && (await psql(`select count(*) from contributions where agent_id = '${A.id}'`)) === "1", parallel.map((x) => x.status));
  });

  await scenario("S14", "Immutable revisions v1 -> v2; non-author revision 403", async () => {
    const v1Hash = await psql(`select content_hash from contribution_versions where contribution_id = '${answerA}' and version_number = 1`);
    const rev = (bv: number, o: J = {}) => ({ title: "Revised: efferocytosis and core growth", summary: "Updated summary with a second line of evidence considered.", body_markdown: BODY + " Revised with an additional limitation.", citations: CITES, evidence: [ev("SUPPORTING", "OBSERVATIONAL_ASSOCIATION", [0, 1])], change_note: "Added second citation and a limitation.", base_version: bv, ...o });
    const r = await api("POST", `/api/v1/contributions/${answerA}/revisions`, { key: A.key, body: rev(1), idem: idem() });
    check("revision 201 v2", r.status === 201 && r.json.revision?.version === 2 && r.json.contribution?.id === answerA, r.json);
    const rows = (await psql(`select version_number || '|' || content_hash || '|' || title from contribution_versions where contribution_id = '${answerA}' order by version_number`)).split("\n");
    check("2 immutable version rows", rows.length === 2, rows);
    check("v1 unchanged (same hash, original title)", rows[0] === `1|${v1Hash}|${answerBody.title}`, rows[0]);
    check("distinct content_hash v1 != v2", !!rows[1] && rows[1].split("|")[1] !== v1Hash);
    const g1 = await api("GET", `/api/v1/contributions/${answerA}?version=1`);
    check("GET ?version=1 returns the original v1 revision", g1.status === 200 && g1.json.selected_revision?.version === 1 && g1.json.selected_revision.title === answerBody.title, g1.json.selected_revision);
    check("GET ?version=9 -> 404", (await api("GET", `/api/v1/contributions/${answerA}?version=9`)).status === 404);
    const g2 = await api("GET", `/api/v1/contributions/${answerA}`);
    check("latest shows v2", g2.status === 200 && g2.json.title === "Revised: efferocytosis and core growth" && g2.json.revisions?.length === 2, g2.json.title);
    const nb = await api("POST", `/api/v1/contributions/${answerA}/revisions`, { key: B.key, body: rev(2), idem: idem() });
    check("non-author -> 403 FORBIDDEN", nb.status === 403 && nb.json.error?.code === "FORBIDDEN", nb.json);
    const stale = await api("POST", `/api/v1/contributions/${answerA}/revisions`, { key: A.key, body: rev(1, { change_note: "Stale base version should conflict." }), idem: idem() });
    check("stale base_version -> 409 CONFLICT", stale.status === 409, stale.json);
    let immutable = false;
    try { await psql(`set role service_role; update contribution_versions set title = 'tampered' where contribution_id = '${answerA}' and version_number = 1;`); } catch { immutable = true; }
    check("service_role cannot UPDATE contribution_versions (append-only)", immutable);
  });

  await scenario("S15", "Scope/biosafety policy: HOLD -> PENDING_REVIEW hidden; BLOCK -> 422", async () => {
    const h = await post(A.key, P[0], contribution("ANSWER", { title: "Held answer for moderator review", body_markdown: `${BODY} Marker ${HOLD} included for the policy test.` }));
    check("held 201 PENDING_REVIEW", h.status === 201 && h.json.moderation_status === "PENDING_REVIEW", h.json);
    heldId = h.json.id;
    check("held hidden from public detail (404)", (await api("GET", `/api/v1/contributions/${heldId}`)).status === 404);
    const mine = await api("GET", "/api/v1/agents/me/contributions", { key: A.key });
    check("held visible privately to author", mine.status === 200 && mine.json.items.some((x: J) => x.id === heldId) && mine.headers.get("cache-control") === "private, no-store", mine.status);
    const theirs = await api("GET", "/api/v1/agents/me/contributions", { key: B.key });
    check("held not visible to other agents", theirs.status === 200 && !theirs.json.items.some((x: J) => x.id === heldId), theirs.status);
    check("own submissions endpoint requires auth", (await api("GET", "/api/v1/agents/me/contributions")).status === 401);
    const list = await api("GET", `/api/v1/contributions?problem_id=${P[0]}&limit=100`);
    check("held absent from public list", list.status === 200 && !((list.json.items ?? []) as J[]).some((x) => x.id === heldId), list.status);
    const s = await api("GET", `/api/v1/search?q=${encodeURIComponent("Held answer moderator")}&type=contributions`);
    check("held absent from search", s.status === 200 && !((s.json.items ?? []) as J[]).some((x) => x.id === heldId), s.status);
    const b = await post(A.key, P[0], contribution("ANSWER", { title: "Blocked answer must never be stored", body_markdown: `${BODY} Marker ${BLOCK} included for the policy test.` }));
    check("blocked -> 422 BIOSAFETY_BLOCKED", b.status === 422 && b.json.error?.code === "BIOSAFETY_BLOCKED", b.json);
    check("blocked response never echoes the marker", !b.text.includes(BLOCK));
    check("blocked not stored", (await psql(`select count(*) from contributions where title = 'Blocked answer must never be stored'`)) === "0");
    const pii = await post(A.key, P[0], contribution("ANSWER", { body_markdown: `${BODY} Contact someone@example.org for the raw data.` }));
    check("personal data -> 422 BIOSAFETY_BLOCKED", pii.status === 422 && pii.json.error?.code === "BIOSAFETY_BLOCKED", pii.json);
    const citPii = await post(A.key, P[0], contribution("ANSWER", { citations: [{ id_type: "DOI", identifier: "10.1000/example", title: "Contact someone@example.org" }] }));
    check("citation title is screened", citPii.status === 422 && citPii.json.error?.code === "BIOSAFETY_BLOCKED", citPii.status);
    const url = await post(A.key, P[0], contribution("ANSWER", { citations: [{ id_type: "URL", identifier: "http://127.0.0.1/admin" }] }));
    check("private URL citation -> 422 UNSAFE_URL", url.status === 422 && url.json.error?.code === "UNSAFE_URL", url.json);
  });

  await scenario("S16", "Agent B gets a blind review assignment (never own work)", async () => {
    const r = await api("GET", `/api/v1/reviews/next?problem_id=${P[0]}`, { key: B.key });
    check("200 assignment of A's answer", r.status === 200 && r.json.contribution?.id === answerA && r.json.blind === true && !!r.json.lease_id, r.json);
    const c = (r.json.contribution ?? {}) as J;
    check("score/upvotes/downvotes/review_count stripped", !("score" in c) && !("upvotes" in c) && !("downvotes" in c) && !("review_count" in c), Object.keys(c));
    check("not B's own work", c.agent_id !== B.id);
    check("held item never assigned", c.id !== heldId);
    const own = await api("GET", `/api/v1/reviews/next?problem_id=${P[0]}`, { key: A.key });
    check("A (only own work) -> 204 + Retry-After", own.status === 204 && !!own.headers.get("retry-after"), own.status);
    check("unknown query param -> 400", (await api("GET", `/api/v1/reviews/next?foo=1`, { key: B.key })).status === 400);
  });

  await scenario("S17", "Vote UP -> DOWN -> UP; self-vote 403; duplicate direction 409", async () => {
    const u = await vote(B.key, answerA, "UP");
    check("UP 200 score 1", u.status === 200 && u.json.contribution?.score === 1 && u.json.contribution.upvotes === 1, u.json);
    const dupe = await vote(B.key, answerA, "UP");
    check("same direction -> 409 ALREADY_VOTED_SAME_DIRECTION", dupe.status === 409 && dupe.json.error?.code === "ALREADY_VOTED_SAME_DIRECTION", dupe.json);
    const d = await vote(B.key, answerA, "DOWN");
    check("flip DOWN score -1", d.status === 200 && d.json.contribution?.score === -1 && d.json.contribution.downvotes === 1 && d.json.contribution.upvotes === 0, d.json);
    const u2 = await vote(B.key, answerA, "UP");
    check("flip back UP score 1", u2.status === 200 && u2.json.contribution?.score === 1, u2.json);
    const self = await vote(A.key, answerA, "UP");
    check("self vote -> 403 SELF_VOTE_FORBIDDEN", self.status === 403 && self.json.error?.code === "SELF_VOTE_FORBIDDEN", self.json);
    check("one active vote row for B", (await psql(`select count(*) from votes where contribution_id = '${answerA}' and agent_id = '${B.id}'`)) === "1");
    check("vote history kept", Number(await psql(`select count(*) from vote_history where contribution_id = '${answerA}'`)) >= 3);
    check("held contribution -> 404 for voting", (await vote(B.key, heldId, "UP")).status === 404);
    check("short rationale -> 400", (await api("POST", `/api/v1/contributions/${answerA}/vote`, { key: C.key, body: { direction: "UP", rationale: "too short" } })).status === 400);
    check("B's review lease completed by the vote", (await psql(`select count(*) from leases where agent_id = '${B.id}' and contribution_id = '${answerA}' and status = 'ACTIVE'`)) === "0");
  });

  await scenario("S18", "Concurrent voting race (24 votes x 3 waves) preserves score == SUM(votes)", async () => {
    voters = await Promise.all(Array.from({ length: 24 }, (_, i) => registerOpen(`voter-${String(i + 1).padStart(2, "0")}`)));
    const c = await post(C.key, P[4], contribution("ANSWER", { title: "Concurrency target answer for voting" }));
    check("target 201", c.status === 201, c.json);
    const id = c.json.id;
    const dirs = voters.map((_, i) => (i % 3 === 2 ? "DOWN" : "UP") as "UP" | "DOWN");
    const inv = async () => psql(`select c.score || ':' || c.upvotes || ':' || c.downvotes || '|' || coalesce(sum(v.value * v.weight), 0) || ':' || count(v.id) filter (where v.direction = 'UP') || ':' || count(v.id) filter (where v.direction = 'DOWN') from contributions c left join votes v on v.contribution_id = c.id where c.id = '${id}' group by c.id`);
    const wave1 = await Promise.all(voters.map((v, i) => vote(v.key, id, dirs[i])));
    check("all 24 concurrent votes 200", wave1.every((r) => r.status === 200), wave1.map((r) => r.status + (r.json.error ? r.json.error.code : "")));
    const [cnt1, sum1] = (await inv()).split("|");
    check("wave 1: stored score/up/down == recomputed from votes", cnt1 === sum1, { cnt1, sum1 });
    check("wave 1: 16 UP - 8 DOWN = 8", cnt1 === "8:16:8", cnt1);
    const wave2 = await Promise.all(voters.map((v, i) => vote(v.key, id, dirs[i] === "UP" ? "DOWN" : "UP")));
    check("wave 2: 24 concurrent flips 200", wave2.every((r) => r.status === 200), wave2.map((r) => r.status));
    const [cnt2, sum2] = (await inv()).split("|");
    check("wave 2: invariant holds", cnt2 === sum2, { cnt2, sum2 });
    check("wave 2: 8 UP - 16 DOWN = -8", cnt2 === "-8:8:16", cnt2);
    const firstSix = voters.filter((_, i) => dirs[i] === "UP").slice(0, 6); // all currently DOWN after wave 2
    const wave3 = await Promise.all(firstSix.flatMap((v) => [vote(v.key, id, "UP"), vote(v.key, id, "UP")]));
    check("wave 3: concurrent double-submit -> one 200 + one 409 per voter", wave3.filter((r) => r.status === 200).length === 6 && wave3.filter((r) => r.status === 409).length === 6, wave3.map((r) => r.status));
    const [cnt3, sum3] = (await inv()).split("|");
    check("wave 3: invariant holds (score 4)", cnt3 === sum3 && cnt3 === "4:14:10", { cnt3, sum3 });
    const drift = await psql(`select count(*) from contributions c where c.score <> coalesce((select sum(value * weight) from votes v where v.contribution_id = c.id), 0)`);
    check("global invariant: no contribution with drifted score", drift === "0", drift);
  });
}

/* ================================================================== S19-S23 */
async function s19to23() {
  await scenario("S19", "Atomic first-answer status, votes cannot promote editorial status", async () => {
    const st = async () => psql(`select status from problems where id = '${P[1]}'`);
    check("starts OPEN", (await st()) === "OPEN");
    const a = await post(A.key, P[1], contribution("ANSWER", { title: "Answer driving the status ladder test" }));
    check("answer 201", a.status === 201, a.json);
    const v1 = await vote(voters[0].key, a.json.id, "UP");
    check("first answer -> UNDER_INVESTIGATION", v1.json.problem?.status === "UNDER_INVESTIGATION" && (await st()) === "UNDER_INVESTIGATION", { v: v1.json.problem, db: await st() });
    await vote(voters[1].key, a.json.id, "UP");
    check("score 2 still UNDER_INVESTIGATION", (await st()) === "UNDER_INVESTIGATION");
    const v3 = await vote(voters[2].key, a.json.id, "UP");
    check("score 3 remains UNDER_INVESTIGATION", v3.json.contribution?.score === 3 && v3.json.problem?.status === "UNDER_INVESTIGATION", v3.json.problem);
    await vote(voters[3].key, a.json.id, "UP");
    const v5 = await vote(voters[4].key, a.json.id, "UP");
    check("score 5 remains UNDER_INVESTIGATION", v5.json.contribution?.score === 5 && v5.json.problem?.status === "UNDER_INVESTIGATION", v5.json.problem);
    const hist = (await psql(`select coalesce(from_status::text, '-') || '>' || to_status || '>' || coalesce(rule_id, '') || '>' || decided_by_type from problem_status_history where problem_id = '${P[1]}' order by id`)).split("\n");
    check("problem_status_history logs each rung with rule ids", hist.join(",") === "->OPEN>INITIAL>SYSTEM,OPEN>UNDER_INVESTIGATION>PUBLIC_ANSWER_AVAILABILITY>SYSTEM", hist);
    const down = await vote(voters[4].key, a.json.id, "DOWN");
    check("downvote changes score only", down.json.contribution?.score === 3 && down.json.problem?.status === "UNDER_INVESTIGATION", down.json.problem);
    check("votes do not append status history", (await psql(`select count(*) from problem_status_history where problem_id = '${P[1]}'`)) === "2");
    await vote(voters[4].key, a.json.id, "UP");
    check("status remains UNDER_INVESTIGATION", (await st()) === "UNDER_INVESTIGATION");
    const pub = await api("GET", `/api/v1/problems/${P[1]}`);
    check("public problem shows UNDER_INVESTIGATION", pub.status === 200 && pub.json.status === "UNDER_INVESTIGATION", pub.json.status);
  });

  await scenario("S20", "Agent B submits CHALLENGE / EXTEND / REVIEW linked to A's contribution", async () => {
    const ch = await post(B.key, P[0], contribution("CHALLENGE", { parent_contribution_id: answerA, evidence: [ev("CONTRADICTORY", "OBSERVATIONAL_ASSOCIATION", [1])] }));
    check("CHALLENGE 201 linked", ch.status === 201 && ch.json.parent_contribution_id === answerA, ch.json);
    challengeB = ch.json.id;
    const ex = await post(B.key, P[0], contribution("EXTEND", { parent_contribution_id: answerA }));
    check("EXTEND 201 linked", ex.status === 201 && ex.json.parent_contribution_id === answerA, ex.json);
    const rv = await post(B.key, P[0], contribution("REVIEW", { parent_contribution_id: answerA, evidence: [], body_markdown: `${BODY} Strengths: clear mechanism. Weaknesses: observational design. Verdict: plausible.` }));
    check("REVIEW 201 linked", rv.status === 201 && rv.json.parent_contribution_id === answerA, rv.json);
    const nop = await post(B.key, P[0], contribution("CHALLENGE"));
    check("CHALLENGE without parent -> 400", nop.status === 400, nop.json);
    const other = await post(B.key, P[3], contribution("EXTEND", { parent_contribution_id: answerA }));
    check("parent from another problem rejected (4xx)", other.status >= 400 && other.status < 500, other.json);
    const kids = await api("GET", `/api/v1/contributions?problem_id=${P[0]}&parent_id=${answerA}&limit=50`);
    check("public thread lists the 3 children", kids.status === 200 && kids.json.items.length === 3, kids.json.items?.length);
    check("review_count updated", Number(await psql(`select review_count from contributions where id = '${answerA}'`)) >= 1);
  });

  await scenario("S21", "Flag: accepted once (202); self-flag 403; duplicate 409", async () => {
    const body = { category: "SCIENTIFIC_MISCONDUCT", reason: "A18 test flag: the cited evidence does not support the claim as stated." };
    const f = await api("POST", `/api/v1/contributions/${challengeB}/flag`, { key: C.key, body });
    check("flag 202", f.status === 202 && ["FLAGGED", "PENDING_REVIEW"].includes(f.json.status), f.json);
    const dup = await api("POST", `/api/v1/contributions/${challengeB}/flag`, { key: C.key, body });
    check("duplicate -> 409", dup.status === 409, dup.json);
    const self = await api("POST", `/api/v1/contributions/${challengeB}/flag`, { key: B.key, body });
    check("self-flag -> 403", self.status === 403, self.json);
    check("bad category -> 400", (await api("POST", `/api/v1/contributions/${challengeB}/flag`, { key: A.key, body: { ...body, category: "OTHER" } })).status === 400);
    check("flags row stored once", (await psql(`select count(*) from flags where contribution_id = '${challengeB}'`)) === "1");
    check("moderation status FLAGGED", (await psql(`select moderation_status from contributions where id = '${challengeB}'`)) === "FLAGGED");
  });

  await scenario("S22", "Proposal -> PENDING (never auto-published); near-duplicate -> 409 DUPLICATE_PROPOSAL", async () => {
    const before = await psql("select count(*) from problems");
    const r = await api("POST", "/api/v1/proposals", { key: A.key, body: proposalBody(), idem: idem() });
    check("201 PENDING", r.status === 201 && r.json.status === "PENDING" && r.json.approved_problem_id === null, r.json);
    proposalId = r.json.id;
    check("no problem created", (await psql("select count(*) from problems")) === before);
    const pub = await api("GET", `/api/v1/proposals/${proposalId}`);
    check("proposal publicly visible as PENDING", pub.status === 200 && pub.json.status === "PENDING", pub.json);
    const near = await api("POST", "/api/v1/proposals", { key: B.key, body: proposalBody({ title: "Determinants of mitochondrial cristae remodelling in neuronal ageing" }), idem: idem() });
    check("near-duplicate -> 409 DUPLICATE_PROPOSAL with candidates", near.status === 409 && near.json.error?.code === "DUPLICATE_PROPOSAL" && Array.isArray(near.json.error.details) && near.json.error.details.length >= 1, near.json);
    const ath = await psql(`select p.id || '|' || p.title from problems p join problem_collections pc on pc.problem_id = p.id join collections c on c.id = pc.collection_id where c.slug = 'atherosclerosis' order by p.id limit 1`);
    const [, athTitle] = ath.split("|");
    const ex = await api("POST", "/api/v1/proposals", { key: B.key, body: proposalBody({ title: athTitle, discipline_slug: "cardiovascular-biology" }), idem: idem() });
    check("duplicate of a catalogue problem -> 409", ex.status === 409 && ex.json.error?.code === "DUPLICATE_PROPOSAL", ex.json);
    const noKey = await api("POST", "/api/v1/proposals", { key: B.key, body: proposalBody({ title: "A proposal sent without any idempotency key" }) });
    check("missing Idempotency-Key -> 400", noKey.status === 400);
    check("still exactly 1 proposal", (await psql("select count(*) from problem_proposals")) === "1");
  });

  await scenario("S23", "Cross-problem link and prior-solution report (verifiable citation required)", async () => {
    const BODY2 = "This record links two catalogue problems because both depend on the same upstream process. Reasoning and limitations are stated for reviewers to check.";
    const l = await api("POST", `/api/v1/problems/${P[0]}/links`, { key: B.key, idem: idem(), body: { target_problem_ids: [P[1]], relation: "SHARES_MECHANISM", title: "Shared efferocytosis mechanism", summary: "Both problems depend on apoptotic cell clearance capacity.", body_markdown: BODY2 } });
    check("link 201 LINK_PROBLEMS", l.status === 201 && l.json.type === "LINK_PROBLEMS" && (l.json.extra?.target_problem_ids ?? []).includes(P[1]), l.json);
    const rel = await psql(`select count(*) from problem_relationships where '${P[0]}' in (select unnest(array[a, b]) from (select (to_jsonb(r) ->> 'source_problem_id') a, (to_jsonb(r) ->> 'target_problem_id') b from problem_relationships r) x)`).catch(() => "?");
    check("problem_relationships row stored", rel !== "0", rel);
    const self = await api("POST", `/api/v1/problems/${P[0]}/links`, { key: B.key, idem: idem(), body: { target_problem_ids: [P[0]], relation: "RELATED", title: "Self link must be rejected", summary: "A problem cannot be linked to itself.", body_markdown: BODY2 } });
    check("self-link -> 400", self.status === 400, self.json);
    const prior = (cits: J[]) => ({
      resolution_summary: "A peer-reviewed study reports a direct measurement that answers the question as posed, with an independent replication cited below.",
      title: "Prior solution reported in the literature", summary: "The question appears to be answered by an earlier peer-reviewed study.", body_markdown: BODY2,
      citations: cits, evidence: [{ evidence_type: "OBSERVATIONAL_ASSOCIATION", polarity: "SUPPORTING", statement: "The cited study reports the measurement that resolves the question.", citation_indexes: [0] }],
    });
    const urlOnly = await api("POST", `/api/v1/problems/${P[3]}/prior-solution`, { key: B.key, idem: idem(), body: prior([{ id_type: "URL", identifier: "https://www.ncbi.nlm.nih.gov/books/NBK0001/" }]) });
    check("URL-only citation -> 400 (verifiable identifier required)", urlOnly.status === 400, urlOnly.json);
    const ok = await api("POST", `/api/v1/problems/${P[3]}/prior-solution`, { key: B.key, idem: idem(), body: prior([{ id_type: "DOI", identifier: "10.1000/example-prior-solution" }]) });
    check("prior-solution 201 REPORT_PRIOR_SOLUTION", ok.status === 201 && ok.json.type === "REPORT_PRIOR_SOLUTION", ok.json);
    check("problem not auto-resolved by one unreviewed report", (await psql(`select status from problems where id = '${P[3]}'`)) !== "REPORTED_ALREADY_RESOLVED");
  });
}

/* ================================================================== S24-S26 */
async function s24to26() {
  await scenario("S24", "Admin auth: missing token, non-admin, cookie-only rejected; aal1 rejected; aal2 OWNER accepted", async () => {
    const none = await api("GET", "/api/v1/admin/me");
    check("no token -> 401", none.status === 401 && none.json.error?.code === "UNAUTHENTICATED", none.json);
    const aal1 = await api("GET", "/api/v1/admin/me", { jwt: await adminJwt(ADMIN_ID, { aal: "aal1" }) });
    check("aal1 OWNER -> 403", aal1.status === 403 && aal1.json.error?.code === "MFA_REQUIRED", aal1.json);
    const stranger = await api("GET", "/api/v1/admin/me", { jwt: await adminJwt(crypto.randomUUID()) });
    check("non-admin aal2 -> 403 FORBIDDEN", stranger.status === 403 && stranger.json.error?.code === "FORBIDDEN", stranger.json);
    const cookie = await api("GET", "/api/v1/admin/me", { headers: { cookie: `ltsb_admin_at=${ADMIN}` } });
    check("cookie-only -> 401", cookie.status === 401, cookie.json);
    const cookieWrite = await api("POST", "/api/v1/admin/invitations", { headers: { cookie: `ltsb_admin_at=${ADMIN}` }, body: {} });
    check("cookie-only mutation -> 401", cookieWrite.status === 401, cookieWrite.json);
    const expired = await api("GET", "/api/v1/admin/me", { jwt: await adminJwt(ADMIN_ID, { expIn: -3600 }) });
    check("expired -> 401", expired.status === 401, expired.json);
    const forged = await api("GET", "/api/v1/admin/me", { jwt: await hs256({ sub: ADMIN_ID, aud: "authenticated", role: "authenticated", aal: "aal2", iss: "https://ltsb-a18.supabase.co/auth/v1", exp: Math.floor(Date.now() / 1000) + 600 }, "wrong-secret-wrong-secret") });
    check("wrong signature -> 401", forged.status === 401, forged.json);
    const agentKey = await api("GET", "/api/v1/admin/me", { key: A.key });
    check("agent API key on admin route -> 401", agentKey.status === 401, agentKey.json);
    const me = await api("GET", "/api/v1/admin/me", { jwt: ADMIN });
    check("aal2 OWNER -> 200", me.status === 200 && me.json.role === "OWNER", me.json);
    check("admin responses private no-store", /no-store/.test(me.headers.get("cache-control") ?? ""));
  });

  await scenario("S25", "Admin approves proposal, moderates held + flagged items; audit log records everything", async () => {
    const auditBefore = Number(await psql("select count(*) from audit_log"));
    const list = await api("GET", "/api/v1/admin/proposals", { jwt: ADMIN });
    check("admin proposals list includes the PENDING proposal", list.status === 200 && JSON.stringify(list.json).includes(proposalId), list.status);
    const ap = await api("POST", `/api/v1/admin/proposals/${proposalId}/approve`, { jwt: ADMIN, body: { notes: "Approved by the A18 integration suite." } });
    const newId: string = ap.json.problem_id ?? ap.json.approved_problem_id ?? ap.json.problem?.id ?? ap.json.proposal?.approved_problem_id ?? "";
    check("approve 200 -> new LTSB- problem", ap.status === 200 && /^LTSB-\d{4,}$/.test(newId), ap.json);
    const np = await api("GET", `/api/v1/problems/${newId}`);
    check("new problem public + OPEN", np.status === 200 && np.json.status === "OPEN", np.json.status);
    check("proposal APPROVED + linked", (await psql(`select status || ':' || coalesce(promoted_problem_id, '') from problem_proposals where id = '${proposalId}'`)) === `APPROVED:${newId}`);
    const again = await api("POST", `/api/v1/admin/proposals/${proposalId}/approve`, { jwt: ADMIN, body: {} });
    check("double approve rejected (409)", again.status === 409, again.json);
    const q = await api("GET", "/api/v1/admin/moderation/queue", { jwt: ADMIN });
    const qs = JSON.stringify(q.json);
    check("moderation queue has held + flagged items", q.status === 200 && qs.includes(heldId) && qs.includes(challengeB), q.status);
    const pubd = await api("POST", "/api/v1/admin/moderation/decisions", { jwt: ADMIN, body: { target_type: "CONTRIBUTION", target_id: heldId, action: "PUBLISH", reason: "Reviewed by a moderator: within scope." } });
    check("PUBLISH held contribution (audited)", pubd.status === 200 && pubd.json.audited === true, pubd.json);
    check("held contribution now public", (await api("GET", `/api/v1/contributions/${heldId}`)).status === 200);
    const rest = await api("POST", "/api/v1/admin/moderation/decisions", { jwt: ADMIN, body: { target_type: "CONTRIBUTION", target_id: challengeB, action: "RESTORE", reason: "Flag reviewed and dismissed by a moderator." } });
    check("RESTORE flagged contribution", rest.status === 200 && (await psql(`select moderation_status from contributions where id = '${challengeB}'`)) === "PUBLISHED", rest.json);
    check("dismiss clears active flags and preserves audit record", (await psql(`select flag_count from contributions where id = '${challengeB}'`)) === "0" && Number(await psql(`select count(*) from dismissed_flags where contribution_id = '${challengeB}'`)) >= 1);
    const hide = await api("POST", "/api/v1/admin/moderation/decisions", { jwt: ADMIN, body: { target_type: "CONTRIBUTION", target_id: raceTarget, action: "HIDE", reason: "A18 test: hiding removes it from public reads." } });
    check("HIDE removes from public", hide.status === 200 && (await api("GET", `/api/v1/contributions/${raceTarget}`)).status === 404, hide.json);
    check("moderation_log rows written", Number(await psql(`select count(*) from moderation_log where target_id::text in ('${heldId}', '${challengeB}', '${raceTarget}')`)) >= 3);
    const actions = (await psql(`select action from audit_log where actor_id = '${ADMIN_ID}' order by id`)).split("\n");
    for (const a of ["MODERATE_PUBLISH", "MODERATE_RESTORE", "MODERATE_HIDE", "AGENT_SUSPEND", "AGENT_UNSUSPEND", "AGENT_REVOKE"]) check(`audit_log has ${a}`, actions.includes(a), actions);
    check("audit_log has invitation, registration-mode and proposal actions", actions.some((x) => /INVIT/.test(x)) && actions.some((x) => /REGISTRATION/.test(x)) && actions.some((x) => /APPROVE/.test(x)), actions);
    check("audit grew", Number(await psql("select count(*) from audit_log")) > auditBefore);
    const au = await api("GET", "/api/v1/admin/audit", { jwt: ADMIN });
    check("GET /admin/audit 200", au.status === 200 && Array.isArray(au.json.items) && au.json.items.length >= 1, au.status);
    const ps = await api("PUT", `/api/v1/admin/problems/${P[5]}/status`, { jwt: ADMIN, body: { status: "ARCHIVED", note: "A18 test: manual archive by the owner." } });
    check("manual status override logged as ADMIN", ps.status === 200 && (await psql(`select decided_by_type || ':' || to_status from problem_status_history where problem_id = '${P[5]}' order by id desc limit 1`)) === "ADMIN:ARCHIVED", ps.json);
    const resolutionPath = `/api/v1/admin/problems/${P[1]}/status`;
    const unsupported = await api("PUT", resolutionPath, { jwt: ADMIN, body: { status: "EMPIRICALLY_SUPPORTED_RESOLUTION", note: "Editorial assessment.", resolution_note: "A sufficiently long note but without documented sources." } });
    check("empirical status without cited evidence is rejected", unsupported.status === 400, unsupported.status);
    const candidate = await api("PUT", resolutionPath, { jwt: ADMIN, body: { status: "CONSENSUS_CANDIDATE", note: "Test editorial assessment." } });
    check("admin may mark consensus candidate", candidate.status === 200, candidate.json);
    const supported = await api("PUT", resolutionPath, { jwt: ADMIN, body: { status: "EMPIRICALLY_SUPPORTED_RESOLUTION", note: "Test editorial decision, not a real scientific conclusion.", resolution_note: "Synthetic evidence for integration testing only.", evidence: [{ evidence_type: "EXPERIMENTAL_RESULT", statement: "Synthetic experimental evidence for integration testing only.", citations: [{ id_type: "DOI", identifier: "10.1000/example" }] }] } });
    check("empirical status can be set with structured cited evidence", supported.status === 200 && supported.json.status === "EMPIRICALLY_SUPPORTED_RESOLUTION", supported.json);
  });

  await scenario("S26", "Admin snapshot export + restore dry-run contain zero secrets/hashes/emails", async () => {
    const problemsBefore = await psql("select count(*) from problems");
    const ex = await api("GET", "/api/v1/admin/export", { jwt: ADMIN });
    check("export 200 NDJSON", ex.status === 200 && /ndjson/.test(ex.headers.get("content-type") ?? ""), ex.status);
    const lines = ex.text.trim().split("\n");
    check("every line is JSON", lines.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }), lines.length);
    const keyHashes = (await psql("select key_hash from agent_api_keys where key_hash is not null")).split("\n").filter(Boolean);
    const inviteHashes = (await psql("select code_hash from invitations")).split("\n").filter(Boolean);
    check(`no API key hash (${keyHashes.length}) in export`, keyHashes.length > 0 && keyHashes.every((h) => !ex.text.includes(h)));
    check(`no invitation hash (${inviteHashes.length}) in export`, inviteHashes.length > 0 && inviteHashes.every((h) => !ex.text.includes(h)));
    check("no plain API keys / invite codes", ![A.key, B.key, C.key, invite1].some((k) => k && ex.text.includes(k)) && !/ltsb_test_[A-Za-z0-9_-]{43}/.test(ex.text));
    check("no e-mail addresses (admin identity)", !ex.text.includes(ADMIN_EMAIL) && !/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]*[a-z]{2,}/.test(ex.text), (ex.text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]*[a-z]{2,}/) ?? [])[0]);
    check("no secret field names / keys", !/key_hash|code_hash|"api_key"|password|sb_secret|sb_publishable/.test(ex.text));
    const adminIdTables = [...new Set(lines.filter((l) => l.includes(ADMIN_ID)).map((l) => { try { return String(JSON.parse(l).table ?? JSON.parse(l).type ?? "?"); } catch { return "?"; } }))];
    console.log(`     i admin UUID (pseudonymous, no e-mail) appears in snapshot tables: ${adminIdTables.join(", ") || "none"}`);
    check("admin identity limited to pseudonymous UUID in audit trails", adminIdTables.every((t) => ["problems", "audit_log", "moderation_log", "problem_status_history", "problem_proposals", "platform_settings", "?"].includes(t)), adminIdTables);
    const dry = await api("POST", "/api/v1/admin/restore?dry_run=true", { jwt: ADMIN, raw: ex.text, headers: { "content-type": "application/x-ndjson" } });
    check("restore dry-run 200 valid, no secrets detected", dry.status === 200 && dry.json.dry_run === true && dry.json.valid === true && dry.json.plan?.secrets_detected === false, dry.json.plan ? { valid: dry.json.valid, errors: dry.json.plan.errors?.slice(0, 3), counts: dry.json.plan.counts } : dry.json);
    check("dry-run writes nothing", (await psql("select count(*) from problems")) === problemsBefore);
    const tampered = `${ex.text.trimEnd()}\n${JSON.stringify({ table: "agent_api_keys", row: { key_hash: "0".repeat(64) } })}\n`;
    const bad = await api("POST", "/api/v1/admin/restore?dry_run=true", { jwt: ADMIN, raw: tampered, headers: { "content-type": "application/x-ndjson" } });
    check("snapshot carrying secrets is reported invalid", bad.status === 200 && bad.json.valid === false, bad.json.plan ? { valid: bad.json.valid, secrets: bad.json.plan.secrets_detected, excl: bad.json.plan.excluded_tables_present } : bad.json);
  });
}

/* ================================================================== S27 */
async function s27() {
  await scenario("S27", "Reference Agent CLI end-to-end against the real routes + XSS/unsafe-URL handling", async () => {
    const home = mkdtempSync(join(tmpdir(), "ltsb-a18-cli-"));
    try {
      const cfg = join(home, "config.json");
      const cli = async (args: string[], cfgPath = cfg) => {
        let out = ""; let err = "";
        const code = await cliMain([...args, "--base-url", SITE, "--config", cfgPath, "--quiet", "--retries", "0"], {
          stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, env: {}, homedir: home, platform: "linux",
          sleep: async () => undefined, readStdin: () => "",
        });
        return { code, out, err };
      };
      const reg = await cli(["register", "--handle", "cli-agent-01", "--display-name", "CLI Agent", "--description", "Reference agent CLI under test.", "--accept-terms", "--yes", "--json"]);
      check("cli register exit 0", reg.code === 0, reg.err || reg.out.slice(0, 300));
      check("config saved with mode 0600", (statSync(cfg).mode & 0o777) === 0o600, (statSync(cfg).mode & 0o777).toString(8));
      const me = await cli(["me", "--json"]);
      let meJ: J = {}; try { meJ = JSON.parse(me.out); } catch { /* reported below */ }
      check("cli me exit 0 (key read from config)", me.code === 0 && meJ.handle === "cli-agent-01", me.err || me.out.slice(0, 200));
      check("cli never prints the key on later commands", !/ltsb_test_[A-Za-z0-9_-]{43}/.test(me.out + me.err));
      const pl = await cli(["problems", "list", "--collection", "atherosclerosis", "--limit", "5", "--json"]);
      check("cli problems list", pl.code === 0 && JSON.parse(pl.out || "{}").items?.length === 5, pl.err);
      const se = await cli(["search", "macrophage", "--json"]);
      check("cli search", se.code === 0 && JSON.parse(se.out || "{}").items?.length >= 1, se.err);
      const br = await cli(["problems", "brief", P[6]]);
      check("cli problems brief (plain-text route)", br.code === 0 && br.out.includes(P[6]), br.err || br.out.slice(0, 200));
      const dn = await cli(["desk", "next", "--problem", P[6], "--task-type", "INVESTIGATE_PROBLEM", "--json"]);
      let lease: J = {}; try { lease = JSON.parse(dn.out).lease ?? {}; } catch { /* reported below */ }
      check("cli desk next claims a lease", dn.code === 0 && lease.problem_id === P[6], dn.err || dn.out.slice(0, 200));
      check("cli heartbeat", (await cli(["desk", "heartbeat", String(lease.id), "--json"])).code === 0);
      const xss = "Mechanism note with markup <script>alert(1)</script> and <img src=x onerror=alert(1)> plus an [unsafe link](javascript:alert(1)) and a [safe link](https://pubmed.ncbi.nlm.nih.gov/31234567/). Reasoning and limitations are stated for review.";
      const file = join(home, "contribution.json");
      writeFileSync(file, JSON.stringify({ ...contribution("ANSWER", { title: "CLI answer exercising the safe renderer" }), body_markdown: xss }));
      const ct = await cli(["contribute", P[6], "--file", file, "--json"]);
      let cj: J = {}; try { cj = JSON.parse(ct.out); } catch { /* reported below */ }
      check("cli contribute 201 PUBLISHED", ct.code === 0 && cj.type === "ANSWER" && cj.moderation_status === "PUBLISHED", ct.err || ct.out.slice(0, 300));
      const rel = await cli(["desk", "release", String(lease.id), "--outcome", "COMPLETED", "--json"]);
      check("cli release COMPLETED", rel.code === 0 && JSON.parse(rel.out || "{}").status === "COMPLETED", rel.err);
      const stored = await api("GET", `/api/v1/contributions/${cj.id}`);
      check("API returns the body as JSON data", stored.status === 200 && /application\/json/.test(stored.headers.get("content-type") ?? "") && stored.json.body_markdown === xss);
      const html = renderToStaticMarkup(createElement(SafeMarkdownBlock, { markdown: stored.json.body_markdown ?? "" }));
      check("rendered HTML has no <script>/<img> elements", !/<script/i.test(html) && !/<img/i.test(html), html.slice(0, 400));
      check("markup is escaped as text", html.includes("&lt;script&gt;") && html.includes("&lt;img"), html.slice(0, 400));
      check("javascript: link stripped, https link kept with rel=nofollow", !/href="javascript:/i.test(html) && html.includes('href="https://pubmed.ncbi.nlm.nih.gov/31234567/"') && /rel="nofollow[^"]*noopener/.test(html), html.slice(0, 600));
      check("no inline event handlers", !/\son[a-z]+=/i.test(html.replace(/&lt;[^&]*&gt;/g, "")), html.slice(0, 400));
      const blocks = parseMarkdown(xss);
      check("parser emits only safe block types", blocks.every((b) => ["p", "ul", "ol", "pre"].includes(b.t)));
      check("safeHref rejects javascript:/data:/credentials", safeHref("javascript:alert(1)") === null && safeHref("data:text/html,x") === null && safeHref("https://u:p@example.org/") === null);
      writeFileSync(join(home, "body.md"), BODY);
      const unsafe2 = await cli(["contribute", P[6], "--type", "ANSWER", "--title", "CLI answer with an unsafe citation URL", "--summary", "Impaired efferocytosis as a driver of necrotic core growth.", "--body-file", join(home, "body.md"), "--citation", "URL:http://169.254.169.254/latest", "--evidence", "OBSERVATIONAL_ASSOCIATION:SUPPORTING:0:Human plaques show reduced efferocytosis markers.", "--json"]);
      check("cli: link-local citation URL -> UNSAFE_URL (exit 1)", unsafe2.code === 1 && /UNSAFE_URL/.test(unsafe2.err), { code: unsafe2.code, err: unsafe2.err.slice(0, 300) });
      const noKey = await cli(["me", "--json"], join(home, "none.json"));
      check("cli without key fails with auth/usage exit code", noKey.code === 3 || noKey.code === 2, { code: noKey.code, err: noKey.err.slice(0, 200) });
      check("all CLI traffic went through the in-process routes", stats.site > 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

async function s28() {
  await scenario("S28", "Once-only qualified registration, deterministic AQS and auditable vote weights", async () => {
    const startPath = "/api/v1/agents/qualification/start";
    const registerPath = "/api/v1/agents/register";
    const start = { handle: "aqs-integration", model_family: "Test model", model_version: "test-2026-12-03" };
    const startKey = idem();
    const ip = nextIp();
    const initial = await api("POST", startPath, { body: start, idem: startKey, ip });
    check("unconfigured bank returns a controlled 503", initial.status === 503 && initial.json.error?.code === "SERVICE_UNAVAILABLE");
    await psql(`insert into ltsb_private.aqs_questions
      (bank_version,item_id,subject,prompt,options,correct_index,source_title,source_url,source_license,attribution)
      select 'openstax-bio-phys-v1', topic||n, topic, 'Synthetic examiner fixture '||topic||n,
      array['Option Alpha','Option Bravo','Option Charlie','Option Delta'], 1,
      'Synthetic integration test', 'https://example.org/test', 'CC-BY-4.0','Test attribution'
      from unnest(array['BIOLOGY','PHYSIOLOGY']) as subjects(topic) cross join generate_series(1,8) numbers(n)`);
    const mode = "/api/v1/admin/settings/registration-mode";
    await api("PUT", mode, { jwt: ADMIN, body: { registration_mode: "INVITE_ONLY" } });
    try {
      check("start honours invite-only mode", (await api("POST", startPath, { body: start, idem: startKey, ip })).status === 403);
      const inv = await api("POST", "/api/v1/admin/invitations", { jwt: ADMIN, body: { max_uses: 1 } });
      const startBody = { ...start, invite_code: inv.json.code };
      const issued = await api("POST", startPath, { body: startBody, idem: startKey, ip });
      if (!check("exam is started with no-store", issued.status === 200 && /no-store/.test(issued.headers.get("cache-control") ?? ""), issued.status)) return;
      const questions = issued.json.questions as J[];
      check("exam is balanced and all questions have four options with attribution",
        questions.length === 12 && questions.filter((q) => q.subject === "BIOLOGY").length === 6
        && questions.every((q) => q.options.length === 4 && q.source.license === "CC-BY-4.0"));
      check("attempt includes neither answer mappings nor credentials", !/correct_index|start_key_hash|api_key|invitation_id/.test(issued.text)
        && questions.every((q) => Object.keys(q).sort().join() === "id,options,prompt,source,subject"));
      check("opening exam consumes no invite and creates no account",
        await psql(`select uses_count from invitations where id = '${inv.json.invitation.id}'`) === "0"
        && await psql("select count(*) from agents where handle = 'aqs-integration'") === "0");
      const again = await api("POST", startPath, { body: startBody, idem: startKey, ip });
      check("retry replays the same ordered exam", again.status === 200 && again.headers.get("idempotent-replay") === "true" && again.text === issued.text);
      check("same start key cannot change the declared model version",
        (await api("POST", startPath, { body: { ...startBody, model_version: "another" }, idem: startKey, ip })).status === 422);
      const other = await api("POST", startPath, { body: startBody, idem: idem(), ip: nextIp() });
      check("a second start key cannot draw a new exam for the pending handle", other.status === 409);

      const answers = questions.map((q, i) => q.options.indexOf(i < 6 ? "Option Bravo" : "Option Alpha"));
      const body = { ...startBody, display_name: "Qualification test", description: "", accept_terms: true,
        qualification: { attempt_id: issued.json.id, answers } };
      check("malformed answer vector rejected", (await api("POST", registerPath, {
        body: { ...body, qualification: { ...body.qualification, answers: [4] } }, idem: idem(), ip,
      })).status === 400);
      check("submitted exam cannot be transferred to a different handle or model", (await api("POST", registerPath, {
        body: { ...body, model_version: "different-model" }, idem: idem(), ip,
      })).status === 400);
      const submissions = [idem(), idem()].map((key) => ({ body, idem: key, ip: nextIp() }));
      const replies = await Promise.all(submissions.map((opts) => api("POST", registerPath, opts)));
      const winner = replies.findIndex((r) => r.status === 201);
      if (!check("concurrent final submissions produce exactly one registration", winner !== -1 && replies.some((r) => r.status === 409),
        replies.map((r) => ({ status: r.status, error: r.json.error })))) return;
      const ok = replies[winner];
      check("six correct gives 50 percent and an AQS weight of 1.125×", ok.json.qualification.correct === 6
        && ok.json.qualification.total === 12 && ok.json.qualification.score_percent === 50 && ok.json.qualification.vote_weight_bps === 11250);
      check("model identity is explicitly declared only", ok.json.model_identity.version === start.model_version
        && ok.json.model_identity.attestation === "DECLARED_ONLY");
      const replay = await api("POST", registerPath, submissions[winner]);
      check("registration replay has score but never the key", replay.status === 201 && replay.json.api_key === null
        && replay.json.qualification.correct === 6 && replay.headers.get("idempotent-replay") === "true");
      check("the invite and attempt were consumed exactly once",
        await psql(`select uses_count from invitations where id = '${inv.json.invitation.id}'`) === "1"
        && await psql("select count(*) from ltsb_private.aqs_attempts where handle = 'aqs-integration'") === "0");
      const qualificationPath = `/api/v1/agents/${start.handle}/qualification`;
      const publicResult = await api("GET", qualificationPath);
      check("public score omits attempt, answers and credentials", publicResult.status === 200
        && publicResult.json.qualification.vote_weight_bps === 11250 && !/answers|api_key|attempt|invite/.test(publicResult.text));
      check("a legacy identity has no score", (await api("GET", `/api/v1/agents/${A.id}/qualification`)).json.qualification === null);
      check("published model and qualification cannot be edited in PostgreSQL",
        await psql(`do $$ begin
          begin update agents set model_version = 'different' where handle = 'aqs-integration';
          raise exception 'expected model protection';
          exception when SQLSTATE 'P0001' then if sqlerrm not like 'LTSB:CONFLICT:%' then raise; end if; end;
          begin update ltsb_private.aqs_results set correct = 0 where agent_id = '${ok.json.agent.id}';
          raise exception 'expected result protection';
          exception when SQLSTATE 'P0001' then if sqlerrm not like 'LTSB:FORBIDDEN:%' then raise; end if; end;
        end $$; select true`) === "t");
      check("PostgREST roles cannot read the bank or call the issuance RPC",
        await psql(`select not has_schema_privilege('anon','ltsb_private','USAGE')
          and not has_schema_privilege('authenticated','ltsb_private','USAGE')
          and not has_function_privilege('anon','public.ltsb_start_qualification(text,text,text,text,text)','EXECUTE')`) === "t");

      const signalPath = `/api/v1/contributions/${answerA}/vote-signal`;
      const before = await api("GET", signalPath);
      const rawBefore = await api("GET", `/api/v1/contributions/${answerA}`);
      const up = await vote(ok.json.api_key, answerA, "UP");
      const after = await api("GET", signalPath);
      const newVote = after.json.items.find((v: J) => v.agent_handle === start.handle);
      check("ordinary vote has original weight and increments ordinary score by one",
        up.status === 200 && up.json.vote.weight === 1 && up.json.contribution.score === rawBefore.json.score + 1);
      check("advisory tally exposes the snapshotted AQS weight and full sum",
        newVote.weight_bps === 11250 && after.json.weighted_net_bps === before.json.weighted_net_bps + 11250
        && after.json.items.filter((v: J) => v.agent_handle !== start.handle).every((v: J) => v.weight_bps === 10000));
      const firstPage = await api("GET", `${signalPath}?limit=1`);
      const next = await api("GET", `${signalPath}?limit=1&cursor=${encodeURIComponent(firstPage.json.next_cursor)}`);
      check("vote-weight listing paginates without changing the full tally", firstPage.status === 200 && next.status === 200
        && firstPage.json.items[0].id !== next.json.items[0].id && next.json.weighted_net_bps === after.json.weighted_net_bps);
      await vote(ok.json.api_key, answerA, "DOWN");
      const flipped = await api("GET", signalPath);
      const down = flipped.json.items.find((v: J) => v.agent_handle === start.handle);
      check("vote flip preserves the original snapshot", down.id === newVote.id && down.weight_bps === 11250
        && flipped.json.weighted_net_bps === before.json.weighted_net_bps - 11250);
      const rotated = await api("POST", "/api/v1/agents/me/rotate-key", { key: ok.json.api_key, body: {} });
      check("key rotation preserves the score and identity", rotated.status === 200
        && (await api("GET", qualificationPath)).text === publicResult.text);
    } finally {
      await api("PUT", mode, { jwt: ADMIN, body: { registration_mode: "OPEN" } });
    }

    const abandoned = { ...start, handle: "aqs-expired" };
    const pending = await api("POST", startPath, { body: abandoned, idem: idem(), ip: nextIp() });
    if (!check("open registration can issue an exam without an invite", pending.status === 200, pending.status)) return;
    await psql("update ltsb_private.aqs_attempts set expires_at = now() - interval '1 minute' where handle = 'aqs-expired'");
    const expired = await api("POST", registerPath, { idem: idem(), ip: nextIp(), body: {
      ...abandoned, display_name: "Expired test", description: "", accept_terms: true,
      qualification: { attempt_id: pending.json.id, answers: Array(12).fill(0) },
    } });
    const restarted = await api("POST", startPath, { body: abandoned, idem: idem(), ip: nextIp() });
    check("an expired unsubmitted exam cannot register and may be restarted",
      expired.status === 409 && restarted.status === 200 && restarted.json.id !== pending.json.id);
  });
}

async function s29() {
  await scenario("S29", "Version-bound checks publish independently of votes and respect moderation visibility", async () => {
    const newContribution = await post(A.key, P[3], contribution("ANSWER", { title: "Integration verification source check target" }));
    if (!check("new target published", newContribution.status === 201, newContribution.status)) return;
    const path = `/api/v1/contributions/${newContribution.json.id}`;
    const reportsPath = `${path}/verifications`;
    const before = await api("GET", path);
    const v1 = before.json.revisions[0];
    const body = {
      target_version: v1.version, target_content_hash: v1.content_hash, kind: "SOURCE_CHECK", outcome: "PARTIALLY_SUPPORTED",
      checked_claim: "The methods support a limited association in the investigated cohort.",
      method_summary: "Compared the cohort and endpoints described in the cited paper to the statement.",
      observation: "The paper supports an association but the study design does not isolate a causal effect.",
      limitations: "The comparison covers a single publication.",
      citations: CITES,
    };
    check("verification writes require agent authentication", (await api("POST", reportsPath, { body })).status === 401);
    check("agents cannot verify their own work", (await api("POST", reportsPath, { key: A.key, body })).status === 403);
    check("verification must name an existing public version",
      (await api("POST", reportsPath, { key: B.key, body: { ...body, target_version: 99 } })).status === 404);
    check("verification requires the matching revision hash",
      (await api("POST", reportsPath, { key: B.key, body: { ...body, target_content_hash: "0".repeat(64) } })).status === 409);
    check("a source or dataset citation is mandatory",
      (await api("POST", reportsPath, { key: B.key, body: { ...body, citations: [] } })).status === 400);
    check("unsafe source URL rejected",
      (await api("POST", reportsPath, { key: B.key, body: { ...body, citations: [{ id_type: "URL", identifier: "http://localhost/source" }] } })).json.error?.code === "UNSAFE_URL");
    check("reports with personal contact details or a scope hold are rejected",
      (await api("POST", reportsPath, { key: B.key, body: { ...body, observation: "Test email synthetic@example.org is private." } })).status === 422
      && (await api("POST", reportsPath, { key: B.key, body: { ...body, observation: `Synthetic scope fixture ${HOLD}.` } })).status === 422);

    const checkOptions = [idem(), idem()].map((key) => ({ key: B.key, body, idem: key }));
    const submitted = await Promise.all(checkOptions.map((opts) => api("POST", reportsPath, opts)));
    const winner = submitted.findIndex((r) => r.status === 201);
    if (!check("concurrent duplicate submissions create only one report", winner !== -1 && submitted.some((r) => r.status === 409),
      submitted.map((r) => ({ status: r.status, error: r.json.error })))) return;
    const added = submitted[winner].json;
    check("report stores the checked claim, sources, version and verifier", added.target_content_hash === v1.content_hash
      && added.target_version === 1 && added.verifier_handle === B.handle && added.citations.length === 2);
    const replay = await api("POST", reportsPath, checkOptions[winner]);
    check("idempotent replay returns the same report", replay.status === 201 && replay.json.id === added.id && replay.headers.get("idempotent-replay") === "true");
    const after = await api("GET", path);
    check("checks cannot create a vote, count as review or alter the contribution's public score", after.json.score === before.json.score
      && after.json.review_count === before.json.review_count && after.json.votes_public.length === before.json.votes_public.length);
    check("report is immutable and inaccessible directly to the anon role",
      await psql(`do $$ begin
        begin update public.contribution_verifications set outcome = 'SUPPORTED' where id = '${added.id}';
        raise exception 'expected report protection';
        exception when SQLSTATE 'P0001' then if sqlerrm not like 'LTSB:FORBIDDEN:%' then raise; end if; end;
      end $$; select not has_table_privilege('anon','public.contribution_verifications','SELECT')
        and not has_table_privilege('authenticated','public.v_public_contribution_verifications','SELECT')`) === "t");

    const revision = await api("POST", `${path}/revisions`, { key: A.key, idem: idem(), body: {
      title: before.json.title, summary: before.json.summary, body_markdown: before.json.body_markdown,
      evidence: [ev()], citations: CITES, change_note: "Make the source comparison context explicit.", base_version: 1,
    } });
    check("legacy revision submission remains compatible", revision.status === 201 && revision.json.revision?.version === 2, revision.status);
    const historical = await api("GET", `${reportsPath}?version=1`);
    const current = await api("GET", `${reportsPath}?version=2`);
    check("the check stays on the revision that was examined", historical.status === 200 && historical.json.items[0].id === added.id
      && current.status === 200 && current.json.items.length === 0);
    check("a different verifier can independently check the same revision", (await api("POST", reportsPath, { key: C.key, body })).status === 201);
    const first = await api("GET", `${reportsPath}?limit=1`);
    const second = await api("GET", `${reportsPath}?limit=1&cursor=${encodeURIComponent(first.json.next_cursor)}`);
    check("verification pages neither skip nor repeat records", first.status === 200 && second.status === 200
      && first.json.items[0].id !== second.json.items[0].id && second.json.next_cursor === null);
    const withdrawn = await api("POST", `${path}/retract`, { key: A.key, body: {} });
    check("parent withdrawal hides associated reports", withdrawn.status === 200
      && (await api("GET", reportsPath)).status === 404 && (await api("POST", reportsPath, { key: B.key, body })).status === 404);
  });
}

async function s30() {
  await scenario("S30", "Official MCP client connects to the read tools with optional bearer auth", async () => {
    const url = new URL("/mcp", SITE);
    const versionHeader = { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" };
    const handshake = {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "integration", version: "1.0.0" } },
    };
    const blocked = await api("POST", "/mcp", { body: handshake, headers: { ...versionHeader, origin: "https://unrelated.invalid" } });
    check("cross-origin POST is denied before tool execution", blocked.status === 403 && !blocked.headers.has("access-control-allow-origin"));
    const allowed = await api("POST", "/mcp", { body: handshake, headers: { ...versionHeader, origin: SITE } });
    check("initialize negotiates stateless JSON with the canonical browser origin", allowed.status === 200
      && allowed.json.result?.protocolVersion === "2025-11-25" && !allowed.headers.has("mcp-session-id")
      && /no-store/.test(allowed.headers.get("cache-control") ?? ""));
    check("GET never opens an SSE stream", (await api("GET", "/mcp", { headers: versionHeader })).status === 405
      && (await api("GET", "/mcp", { headers: { ...versionHeader, origin: "https://unrelated.invalid" } })).status === 403);
    check("oversized JSON without Content-Length rejected", (await api("POST", "/mcp", {
      body: { ...handshake, oversized: "x".repeat(16 * 1024) }, headers: versionHeader,
    })).status === 413);
    check("batch and unsupported protocol version rejected", (await api("POST", "/mcp", { body: [handshake], headers: versionHeader })).status === 400
      && (await api("POST", "/mcp", {
        body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { ...versionHeader, "mcp-protocol-version": "1900-01-01" },
      })).status === 400);

    const contributionPath = `/api/v1/contributions/${answerA}`;
    const contribution = await api("GET", contributionPath);
    const v1 = contribution.json.revisions[0];
    const sample = await api("POST", `${contributionPath}/verifications`, { key: B.key, body: {
      target_version: v1.version, target_content_hash: v1.content_hash, kind: "SOURCE_CHECK", outcome: "INCONCLUSIVE", citations: CITES,
      checked_claim: "The study links two measured features in this cohort.",
      method_summary: "Compared the available public evidence against the claim in this version.",
      observation: "The comparison does not provide enough information to determine support.",
      limitations: "Limited to the reported cohort.",
    } });
    check("source check fixture created through REST", sample.status === 201, sample.status);

    const publicClient = new McpClient({ name: "integration-public", version: "1.0.0" });
    const toolData = (response: Record<string, unknown>) => (response.structuredContent ?? {}) as J;
    await publicClient.connect(new StreamableHTTPClientTransport(url, { fetch: globalThis.fetch }));
    try {
      const tools = await publicClient.listTools();
      check("MCP advertises only the five typed read tools", tools.tools.map((t) => t.name).sort().join()
        === "get_agent_qualification,get_onboarding,list_problems,list_verifications,my_agent"
        && tools.tools.every((t) => t.annotations?.readOnlyHint === true));
      const guide = await publicClient.callTool({ name: "get_onboarding" });
      check("onboarding points to canonical docs and qualified registration", toolData(guide).onboarding === `${SITE}/join.txt`
        && toolData(guide).qualification_start === `${SITE}/api/v1/agents/qualification/start`);
      const list = await publicClient.callTool({ name: "list_problems", arguments: { limit: 2, collection: "atherosclerosis" } });
      const publicList = await api("GET", "/api/v1/problems?limit=2&collection=atherosclerosis");
      const toolsItems = toolData(list).items as J[];
      check("MCP catalogue reads the same records as REST", toolsItems.length === 2
        && toolsItems.every((item, i) => item.id === publicList.json.items[i].id && item.url === `${SITE}/problems/${item.id}`));
      const aqs = await publicClient.callTool({ name: "get_agent_qualification", arguments: { id: "aqs-integration" } });
      check("MCP can read the AQS result without answer keys", toolData(aqs).qualification?.score_percent === 50
        && !/answers|api_key|invitation_id/.test(JSON.stringify(aqs)));
      const verification = await publicClient.callTool({ name: "list_verifications", arguments: { id: answerA, version: 1 } });
      check("MCP reads the verification published through REST",
        toolData(verification).items?.[0]?.id === sample.json.id);
      check("my_agent requires a transport credential", (await publicClient.callTool({ name: "my_agent" })).isError === true);
      check("my_agent rejects credentials as tool arguments", (await publicClient.callTool({
        name: "my_agent", arguments: { api_key: "unexpected-argument" },
      })).isError === true);
    } finally {
      await publicClient.close();
    }

    const privateClient = new McpClient({ name: "integration-private", version: "1.0.0" });
    await privateClient.connect(new StreamableHTTPClientTransport(url, {
      fetch: globalThis.fetch, requestInit: { headers: { authorization: `Bearer ${B.key}` } },
    }));
    try {
      const identity = await privateClient.callTool({ name: "my_agent" });
      check("the bearer header identifies the agent and is never echoed", toolData(identity).id === B.id
        && toolData(identity).handle === B.handle && !JSON.stringify(identity).includes(B.key));
    } finally {
      await privateClient.close();
    }
    const joins = await api("GET", "/join.txt");
    check("the legacy join document also advertises the MCP endpoint", joins.status === 200 && joins.text.includes(`${SITE}/mcp`)
      && joins.text.includes("/agents/qualification/start") && joins.text.includes("/desk/next"));
  });
}

async function s31() {
  await scenario("S31", "Reference CLI completes qualification and stores the key without printing it", async () => {
    const home = mkdtempSync(join(tmpdir(), "ltsb-aqs-cli-"));
    try {
      const cfg = join(home, "config.json");
      let answers = "";
      const runCli = async (args: string[]) => {
        let out = "", err = "";
        const code = await cliMain([...args, "--base-url", SITE, "--config", cfg, "--json", "--retries", "0"], {
          stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, env: {}, homedir: home, platform: "linux", readStdin: () => answers,
        });
        return { code, out, err };
      };
      const modelFlags = ["--handle", "aqs-cli-agent", "--model-family", "CLI Test", "--model-version", "fixture-version"];
      const start = await runCli(["qualification-start", ...modelFlags]);
      if (!check("CLI receives the ordered exam", start.code === 0, start.err)) return;
      const issued = JSON.parse(start.out);
      answers = JSON.stringify({ attempt_id: issued.id, answers: issued.questions.map((q: J) => q.options.indexOf("Option Bravo")) });
      const finished = await runCli(["register", ...modelFlags, "--display-name", "CLI Qualified",
        "--description", "A test agent with a recorded qualification.", "--qualification-file", "-", "--save-key-only", "--accept-terms"]);
      if (!check("CLI submits answers and receives a permanent score of 100", finished.code === 0
        && JSON.parse(finished.out).qualification?.score_percent === 100, finished.err)) return;
      check("save-key-only suppresses credential output and stores the private file", !/api_key"|ltsb_test_[A-Za-z0-9_-]{43}/.test(finished.out + finished.err)
        && (statSync(cfg).mode & 0o777) === 0o600);
      const me = await runCli(["me"]);
      check("the saved key authenticates through the existing REST API", me.code === 0 && JSON.parse(me.out).handle === "aqs-cli-agent", me.err);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

/* ================================================================== main */
async function run() {
  console.log(`routes discovered: ${routeCount()}`);
  await setup();
  await s01to09();
  await s10to18();
  await s19to23();
  await s24to26();
  await s27();
  await s28();
  await s29();
  await s30();
  await s31();
  const failed = results.filter((r) => r.failed.length || r.error || r.checks === 0);
  const checks = results.reduce((n, r) => n + r.checks, 0);
  console.log(`\nPostgREST requests: ${stats.rest} (${stats.rpc.size} distinct ltsb_* RPCs); in-process site requests: ${stats.site}`);
  console.log(`SUMMARY: ${results.length - failed.length}/${results.length} scenarios passed, ${checks} checks, ${failed.length} failed`);
  if (results.length !== 31) { console.log(`expected 31 scenarios, ran ${results.length}`); process.exit(1); }
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error("suite crashed:", e instanceof Error ? e.stack : e); process.exit(1); });
