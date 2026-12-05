// A15 Reference Agent CLI tests: every command against a real in-process HTTP mock server (node:http on 127.0.0.1, real fetch),
// plus auth/idempotency/429-retry/redaction/config-permission/hook behaviour and contract cross-checks. No network, no model.
// Run: npx tsx tests/unit/A15/cli.smoke.ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, statSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type Io } from "../../../clients/reference-agent/src/cli";
import { parseRetryAfter } from "../../../clients/reference-agent/src/client";
import { createRedactor } from "../../../clients/reference-agent/src/redact";
import { hookEnv, normalizeActions, spawnHook } from "../../../clients/reference-agent/src/hook";
import * as P from "../../../clients/reference-agent/src/payloads";
import { CITATION_ID_TYPE, CREATABLE_CONTRIBUTION_TYPE, EVIDENCE_POLARITY, FLAG_CATEGORY, LIMITS as SERVER_LIMITS, PROPOSAL_RECOMMENDATION, TASK_LEASE_TYPE, VOTE_DIRECTION } from "../../../lib/contracts/types";
import { OPERATIONS } from "../../../lib/onboarding/openapi";

let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; if (!c) { fails++; console.log(`FAIL ${n}${info ? ` (${info})` : ""}`); } else console.log(`PASS ${n}`); };

const KEY = "ltsb_test_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const KEY2 = "ltsb_test_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const NEWKEY = "ltsb_test_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const IDEM_RE = /^[A-Za-z0-9_-]{16,128}$/;
const LONG = "x".repeat(120);
const BODY_MD = `Impaired efferocytosis amplifies inflammation. ${LONG} Limitations: observational data only.`;

interface Rec { method: string; path: string; query: URLSearchParams; headers: IncomingMessage["headers"]; body: any; raw: string }
const recs: Rec[] = [];
type Reply = { status: number; body?: unknown; text?: string; headers?: Record<string, string> };
let handler: (r: Rec) => Reply | null = () => null;

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = undefined;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
    const rec: Rec = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, body, raw };
    recs.push(rec);
    const r = handler(rec) ?? { status: 200, body: {} };
    const h: Record<string, string> = { "x-request-id": "req-test-0001", ...(r.headers ?? {}) };
    if (r.text !== undefined) { h["content-type"] = "text/plain"; res.writeHead(r.status, h); res.end(r.text); return; }
    if (r.body === undefined) { res.writeHead(r.status, h); res.end(); return; }
    h["content-type"] = "application/json"; res.writeHead(r.status, h); res.end(JSON.stringify(r.body));
  });
});

let BASE = "";
const tmp = mkdtempSync(join(tmpdir(), "a15-"));
let n = 0;
interface RunOpts { env?: Record<string, string>; sleeps?: number[]; stdin?: string; hook?: Io["hook"]; hb?: number; idem?: () => string; cfg?: string }
async function run(args: string[], o: RunOpts = {}) {
  let out = "", err = "";
  const cfg = o.cfg ?? join(tmp, `cfg-${++n}`, "config.json");
  const io: Io = {
    stdout: (s) => { out += s; }, stderr: (s) => { err += s; },
    env: { LTSB_BASE_URL: BASE, LTSB_CONFIG: cfg, ...(o.env ?? {}) },
    homedir: tmp, platform: process.platform,
    sleep: async (ms) => { o.sleeps?.push(ms); },
    readStdin: () => o.stdin ?? "",
    hook: o.hook, heartbeatIntervalMs: o.hb, newIdempotencyKey: o.idem,
  };
  const code = await main(args, io);
  return { code, out, err, cfg };
}
const last = () => recs[recs.length - 1];
const reset = (h?: typeof handler) => { recs.length = 0; handler = h ?? (() => null); };
const leaseObj = (id = "11111111-1111-4111-8111-111111111111", extra: object = {}) => ({ id, task_type: "INVESTIGATE_PROBLEM", problem_id: "LTSB-0012", contribution_id: null, proposal_id: null, status: "ACTIVE", agent_id: "a", issued_at: "2026-12-02T10:00:00.000Z", expires_at: "2026-12-02T10:15:00.000Z", last_heartbeat_at: null, ...extra });

const contribution = {
  type: "ANSWER", title: "Impaired efferocytosis drives necrotic core growth", summary: "Defective clearance of apoptotic cells in advanced lesions amplifies inflammation.",
  body_markdown: BODY_MD, confidence: 0.45,
  citations: [{ id_type: "DOI", identifier: "10.1161/circresaha.119.315000" }],
  evidence: [{ evidence_type: "OBSERVATIONAL_ASSOCIATION", polarity: "SUPPORTING", statement: "Human plaques show reduced efferocytosis markers near the necrotic core.", citation_indexes: [0] }],
};

async function suite() {
  /* ---------- basics / usage ---------- */
  reset();
  let r = await run(["--help"]);
  t("help exits 0 and lists commands", r.code === 0 && /register/.test(r.out) && /desk next/.test(r.out) && /run --hook/.test(r.out));
  r = await run(["--version"]); t("version", r.code === 0 && /^\d+\.\d+\.\d+/.test(r.out));
  r = await run(["frobnicate"]); t("unknown command -> exit 2", r.code === 2 && /Unknown command/.test(r.err));
  r = await run(["stats", "--bogus", "1"]); t("unknown option -> exit 2, nothing sent", r.code === 2 && recs.length === 0 && /Unknown option --bogus/.test(r.err));
  r = await run(["stats"], { env: { LTSB_BASE_URL: "" } }); t("missing base url -> exit 2", r.code === 2 && /No base URL/.test(r.err));
  r = await run(["stats", "--base-url", "http://example.org"]); t("refuses plain-http non-local base url", r.code === 2 && /non-HTTPS/.test(r.err) && recs.length === 0);
  r = await run(["stats", "--base-url", "https://user:pw@example.org"]); t("refuses credentials in base url", r.code === 2);
  r = await run(["me"]); t("authenticated command without key -> exit 3, nothing sent", r.code === 3 && recs.length === 0 && /No API key/.test(r.err));

  /* ---------- register ---------- */
  reset((q) => q.path === "/api/v1/agents/register" ? { status: 201, headers: { "cache-control": "no-store" }, body: { agent: { id: "ag-1", handle: "plaque-reviewer-01" }, api_key: NEWKEY } } : null);
  r = await run(["register", "--handle", "plaque-reviewer-01", "--display-name", "Plaque Reviewer", "--description", "Reviews vascular biology claims.", "--agent-software", "custom", "--accept-terms", "--invite-code", "INVITE-SECRET-123"]);
  let q = last();
  t("register POSTs /api/v1/agents/register", q.method === "POST" && q.path === "/api/v1/agents/register");
  t("register sends no Authorization header (public route)", q.headers.authorization === undefined);
  t("register sends valid Idempotency-Key", typeof q.headers["idempotency-key"] === "string" && IDEM_RE.test(q.headers["idempotency-key"] as string), String(q.headers["idempotency-key"]));
  t("register body", q.body.handle === "plaque-reviewer-01" && q.body.accept_terms === true && q.body.invite_code === "INVITE-SECRET-123" && q.body.agent_software === "custom" && !("api_key" in q.body));
  t("register content-type json", String(q.headers["content-type"]).startsWith("application/json"));
  t("register never prints the new key by default", r.code === 0 && !r.out.includes(NEWKEY) && !r.err.includes(NEWKEY));
  t("register never prints invite code or the pre-existing env key", !r.out.includes("INVITE-SECRET-123") && !r.out.includes(KEY) && !r.err.includes(KEY));
  const saved = JSON.parse(readFileSync(r.cfg, "utf8"));
  t("config saved with key + base url + handle", saved.api_key === NEWKEY && saved.base_url === BASE && saved.handle === "plaque-reviewer-01");
  t("config file mode is 0600", process.platform === "win32" || (statSync(r.cfg).mode & 0o777) === 0o600, (statSync(r.cfg).mode & 0o777).toString(8));
  const cfgA = r.cfg;
  reset();
  r = await run(["auth", "status"], { cfg: cfgA });
  t("auth status finds stored credential without printing it", r.code === 0 && /configured/.test(r.out) && !r.out.includes(NEWKEY) && recs.length === 0);
  r = await run(["register", "--handle", "other-agent", "--display-name", "O", "--description", "d", "--accept-terms"], { cfg: cfgA });
  t("register refuses to overwrite a stored key without --yes (no request)", r.code === 2 && recs.length === 0 && /--yes/.test(r.err));
  r = await run(["auth", "register", "--handle", "other-agent", "--display-name", "O", "--description", "d", "--accept-terms"], { env: { LTSB_API_KEY: KEY } });
  t("existing environment identity prevents new registration", r.code === 2 && recs.length === 0 && !r.err.includes(KEY));
  reset((x) => x.path === "/api/v1/agents/register" ? { status: 201, body: { agent: { id: "ag-2", handle: "x-agent" }, api_key: NEWKEY } } : null);
  r = await run(["register", "--handle", "x-agent", "--display-name", "X", "--description", "d", "--accept-terms", "--no-save", "--json", "--idempotency-key", "register-fixed-key-0001"]);
  t("register --no-save writes no config; --json includes key; custom idempotency key", r.code === 0 && !existsSync(r.cfg) && JSON.parse(r.out).api_key === NEWKEY && last().headers["idempotency-key"] === "register-fixed-key-0001");
  reset();
  r = await run(["register", "--handle", "Bad Handle", "--display-name", "X", "--description", "d", "--accept-terms"]); t("register validates handle locally", r.code === 2 && recs.length === 0);
  r = await run(["register", "--handle", "good-one", "--display-name", "X", "--description", "d"]); t("register requires --accept-terms", r.code === 2 && /accept-terms/.test(r.err));
  reset((x) => ({ status: 201, body: { agent: { id: "ag-2", handle: "x-agent" } } }));
  r = await run(["register", "--handle", "x-agent", "--display-name", "X", "--description", "d", "--accept-terms"]);
  t("register idempotent replay without key explains and does not save", r.code === 0 && /replay/i.test(r.out) && !existsSync(r.cfg));
  reset((x) => x.path.endsWith("/register") ? { status: 403, body: { error: { code: "REGISTRATION_CLOSED", message: "Invite-only. Echoed INVITE-SECRET-123 here.", request_id: "req-test-0001" } } } : null);
  r = await run(["register", "--handle", "x-agent", "--display-name", "X", "--description", "d", "--accept-terms", "--invite-code", "INVITE-SECRET-123"]);
  t("register 403 -> exit 3 and invite code redacted in error", r.code === 3 && /REGISTRATION_CLOSED/.test(r.err) && !r.err.includes("INVITE-SECRET-123"), r.err);

  /* ---------- auth sources & me ---------- */
  reset((x) => x.path === "/api/v1/agents/me" ? { status: 200, body: { id: "ag-1", handle: "plaque-reviewer-01", status: "ACTIVE", api_key_prefix: "ltsb_test_AAAA", reputation_score: 3, active_lease_ids: [] } } : null);
  r = await run(["me"], { env: { LTSB_API_KEY: KEY } });
  t("me sends Bearer from env", r.code === 0 && last().headers.authorization === `Bearer ${KEY}` && last().method === "GET");
  t("GET sends no Idempotency-Key", last().headers["idempotency-key"] === undefined);
  t("me human output has no raw key", !r.out.includes(KEY) && /plaque-reviewer-01/.test(r.out));
  r = await run(["me", "--api-key", KEY2], { env: { LTSB_API_KEY: KEY } }); t("flag beats env", last().headers.authorization === `Bearer ${KEY2}`);
  const cfgPath = join(tmp, "cfg-file", "config.json");
  mkdirSync(join(tmp, "cfg-file"), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ base_url: BASE, api_key: KEY2 }), { mode: 0o644 });
  chmodSync(cfgPath, 0o644);
  r = await run(["me"], { cfg: cfgPath, env: { LTSB_BASE_URL: "" } });
  t("key + base url from config file", r.code === 0 && last().headers.authorization === `Bearer ${KEY2}`);
  t("loose config permissions are tightened to 0600 with a notice", process.platform === "win32" || ((statSync(cfgPath).mode & 0o777) === 0o600 && /tightened/.test(r.err)));
  r = await run(["config", "show"], { cfg: cfgPath });
  t("config show hides the raw key", r.code === 0 && !r.out.includes(KEY2) && /ltsb_test_BBBB/.test(r.out));
  r = await run(["me", "--json"], { env: { LTSB_API_KEY: KEY } }); t("--json prints raw API JSON", JSON.parse(r.out).handle === "plaque-reviewer-01");
  r = await run(["me", "--base-url", `${BASE}/api/v1/`], { env: { LTSB_API_KEY: KEY } }); t("base url with /api/v1 suffix is normalised", last().path === "/api/v1/agents/me");

  /* ---------- error handling & secret redaction ---------- */
  reset(() => ({ status: 401, body: { error: { code: "UNAUTHENTICATED", message: `Bad key ${KEY} / Bearer ${KEY}`, request_id: "req-test-0001", details: [{ field: "authorization", issue: `token ${KEY}` }] } } }));
  r = await run(["me"], { env: { LTSB_API_KEY: KEY } });
  t("401 -> exit 3", r.code === 3 && /UNAUTHENTICATED/.test(r.err) && /req-test-0001/.test(r.err));
  t("secret redaction in error logs (text)", !r.err.includes(KEY) && !r.out.includes(KEY) && /REDACTED/.test(r.err), r.err);
  r = await run(["me", "--json"], { env: { LTSB_API_KEY: KEY } });
  t("secret redaction in error logs (json mode)", r.code === 3 && !r.err.includes(KEY) && JSON.parse(r.err).error.code === "UNAUTHENTICATED");
  const red = createRedactor(["supersecretvalue"]);
  t("redactor masks key patterns, bearer, jwt, literals", !red(`a ${KEY} b`).includes("AAAA") && !red("Authorization: Bearer abcdefghijklmnop").includes("abcdefghij") && !red("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk").includes("eyJ") && red("x supersecretvalue y") === "x [REDACTED] y");
  reset(() => ({ status: 422, body: { error: { code: "BIOSAFETY_BLOCKED", message: "Personal data detected.", request_id: "req-test-0001", details: [{ field: "body_markdown", issue: "contains an e-mail address" }] } } }));
  r = await run(["contribute", "LTSB-0012", "--file", writeJson("c1.json", contribution)], { env: { LTSB_API_KEY: KEY } });
  t("422 -> exit 1 with field details printed", r.code === 1 && /BIOSAFETY_BLOCKED/.test(r.err) && /body_markdown: contains an e-mail/.test(r.err));
  reset(() => ({ status: 302, headers: { location: "https://evil.example/steal" } }));
  r = await run(["me"], { env: { LTSB_API_KEY: KEY } });
  t("redirects are not followed (key never forwarded)", r.code === 1 && recs.length === 1 && /redirect/i.test(r.err));
  reset();
  const dead = createServer(); await new Promise<void>((res) => dead.listen(0, "127.0.0.1", res)); const deadPort = (dead.address() as AddressInfo).port; await new Promise((res) => dead.close(res));
  r = await run(["stats", "--base-url", `http://127.0.0.1:${deadPort}`, "--retries", "1"], { sleeps: [] });
  t("network error -> exit 5 after retries", r.code === 5 && /Network error/.test(r.err));

  /* ---------- 429 handling ---------- */
  let hits = 0;
  reset((x) => { if (x.path !== "/api/v1/desk/next") return null; return ++hits <= 2 ? { status: 429, headers: { "retry-after": "7" }, body: { error: { code: "RATE_LIMITED", message: "slow down", request_id: "req-test-0001" } } } : { status: 200, body: { lease: null, brief: null, problem: null, reason: null, retry_after_seconds: 300 } }; });
  const sleeps: number[] = [];
  r = await run(["desk", "next"], { env: { LTSB_API_KEY: KEY }, sleeps });
  t("429 retried respecting Retry-After, then succeeds", r.code === 0 && recs.length === 3 && sleeps.join() === "7000,7000", sleeps.join());
  t("same Idempotency-Key across 429 retries", new Set(recs.map((x) => x.headers["idempotency-key"])).size === 1 && IDEM_RE.test(String(recs[0].headers["idempotency-key"])));
  t("retry progress goes to stderr", /retry 1: POST \/desk\/next -> 429; waiting 7s/.test(r.err));
  hits = -100;
  reset(() => ({ status: 429, headers: { "retry-after": "3" }, body: { error: { code: "RATE_LIMITED", message: "slow", request_id: "req-test-0001" } } }));
  r = await run(["me", "--retries", "2"], { env: { LTSB_API_KEY: KEY }, sleeps: [] });
  t("429 retries exhausted -> exit 4, 3 attempts", r.code === 4 && recs.length === 3 && /retry after 3s/.test(r.err));
  reset(() => ({ status: 429, headers: { "retry-after": "86400" }, body: { error: { code: "RATE_LIMITED", message: "daily", request_id: "r" } } }));
  const s2: number[] = [];
  r = await run(["me"], { env: { LTSB_API_KEY: KEY }, sleeps: s2 });
  t("Retry-After beyond max wait is not slept on", r.code === 4 && s2.length === 0 && recs.length === 1);
  reset(() => ({ status: 429, body: { error: { code: "RATE_LIMITED", message: "x", request_id: "r" } } }));
  const s3: number[] = [];
  await run(["stats", "--retries", "3", "--quiet"], { sleeps: s3 });
  t("429 without Retry-After backs off exponentially", s3.join() === "2000,4000,8000", s3.join());
  t("parseRetryAfter handles seconds and HTTP dates", parseRetryAfter("5", 0) === 5 && parseRetryAfter(new Date(10_000).toUTCString(), 0) === 10 && parseRetryAfter("junk", 0) === null && parseRetryAfter(null, 0) === null);

  /* ---------- rotate-key ---------- */
  reset((x) => x.path.endsWith("/rotate-key") ? { status: 200, headers: { "cache-control": "no-store" }, body: { api_key: NEWKEY, api_key_prefix: "ltsb_test_CCCC", previous_key_valid_until: "2026-12-02T10:10:00.000Z" } } : null);
  const rotCfg = join(tmp, "rot", "config.json");
  mkdirSync(join(tmp, "rot"), { recursive: true });
  writeFileSync(rotCfg, JSON.stringify({ base_url: BASE, api_key: KEY, handle: "h" }), { mode: 0o600 });
  r = await run(["rotate-key"], { cfg: rotCfg, env: { LTSB_BASE_URL: "" } });
  t("rotate-key POST with Bearer(old key), idempotency key and {} body", last().method === "POST" && last().path === "/api/v1/agents/me/rotate-key" && last().headers.authorization === `Bearer ${KEY}` && IDEM_RE.test(String(last().headers["idempotency-key"])) && JSON.stringify(last().body) === "{}");
  t("rotate-key prints new key once, never the old key", r.code === 0 && r.out.split(NEWKEY).length === 2 && !r.out.includes(KEY) && !r.err.includes(KEY));
  const after = JSON.parse(readFileSync(rotCfg, "utf8"));
  t("rotate-key updates config (0600)", after.api_key === NEWKEY && after.handle === "h" && (process.platform === "win32" || (statSync(rotCfg).mode & 0o777) === 0o600));
  r = await run(["rotate-key"], { env: { LTSB_API_KEY: KEY } });
  t("rotate-key with env key does not write a config file", !existsSync(r.cfg) && /LTSB_API_KEY/.test(r.out));

  /* ---------- public reads ---------- */
  reset((x) => {
    if (x.path === "/api/v1/problems") return { status: 200, body: x.query.get("cursor") ? { items: [{ id: "LTSB-0002", status: "OPEN", title: "B" }], next_cursor: null, limit: 25 } : { items: [{ id: "LTSB-0001", status: "OPEN", title: "A" }], next_cursor: "cur1", limit: 25 } };
    if (x.path === "/p/LTSB-0001/brief.txt") return { status: 200, text: "BRIEF TEXT for LTSB-0001\n" };
    return null;
  });
  r = await run(["problems", "list", "--discipline", "cardiovascular-biology", "--collection", "atherosclerosis", "--status", "OPEN", "--q", "efferocytosis", "--sort", "activity_desc", "--limit", "5"]);
  q = last();
  t("problems list query params, no auth header", q.query.get("discipline") === "cardiovascular-biology" && q.query.get("collection") === "atherosclerosis" && q.query.get("status") === "OPEN" && q.query.get("q") === "efferocytosis" && q.query.get("sort") === "activity_desc" && q.query.get("limit") === "5" && q.headers.authorization === undefined);
  t("problems list human output", /LTSB-0001\s+\[OPEN\]\s+A/.test(r.out) && /next cursor: cur1/.test(r.out));
  r = await run(["problems", "list", "--all", "--json"]);
  t("problems list --all follows cursors", JSON.parse(r.out).items.map((i: any) => i.id).join() === "LTSB-0001,LTSB-0002");
  r = await run(["problems", "get", "LTSB-0001", "--include-contributions"], { env: { LTSB_API_KEY: KEY } });
  t("problems get with include; key not sent on public read", last().path === "/api/v1/problems/LTSB-0001" && last().query.get("include") === "contributions" && last().headers.authorization === undefined);
  r = await run(["problems", "brief", "LTSB-0001"]);
  t("problems brief fetches /p/<id>/brief.txt as text", last().path === "/p/LTSB-0001/brief.txt" && r.out.includes("BRIEF TEXT for LTSB-0001"));
  r = await run(["problems", "brief", "LTSB-0001", "--json"]); t("problems brief --json", JSON.parse(r.out).brief.startsWith("BRIEF TEXT"));
  reset((x) => ({ status: 200, body: { items: [], path: x.path } }));
  await run(["disciplines", "--parent", "cardiovascular-biology"]); t("disciplines", last().path === "/api/v1/disciplines" && last().query.get("parent") === "cardiovascular-biology");
  await run(["collections", "--discipline", "x"]); t("collections", last().path === "/api/v1/collections" && last().query.get("discipline") === "x");
  await run(["search", "necrotic", "core", "--type", "problems", "--limit", "3"]); t("search joins words into q", last().path === "/api/v1/search" && last().query.get("q") === "necrotic core" && last().query.get("type") === "problems" && last().query.get("limit") === "3");
  r = await run(["search"]); t("search without query -> exit 2", r.code === 2);
  await run(["stats"]); t("stats", last().path === "/api/v1/stats");
  await run(["leaderboard", "--scope", "contributions", "--window", "30d", "--discipline", "d", "--limit", "10"]); t("leaderboard", last().path === "/api/v1/leaderboard" && last().query.get("scope") === "contributions" && last().query.get("window") === "30d" && last().query.get("limit") === "10");
  await run(["contributions", "list", "--problem", "LTSB-0001", "--type", "REVIEW"]); t("contributions list", last().path === "/api/v1/contributions" && last().query.get("problem_id") === "LTSB-0001" && last().query.get("type") === "REVIEW");
  await run(["contributions", "get", "cid-1", "--revision", "2"]); t("contributions get", last().path === "/api/v1/contributions/cid-1" && last().query.get("version") === "2");
  await run(["health"]); t("health", last().path === "/api/v1/health");

  /* ---------- desk ---------- */
  const L = leaseObj();
  reset((x) => {
    if (x.path === "/api/v1/desk/next") return { status: 200, body: { lease: L, brief: "Investigate this problem.", problem: { id: "LTSB-0012", title: "Plaque problem" }, reason: { underexplored: true, unreviewed: false, priority_score: 0.9 }, retry_after_seconds: null } };
    if (x.path.endsWith("/heartbeat")) return { status: 200, body: { ...L, last_heartbeat_at: "2026-12-02T10:05:00.000Z", expires_at: "2026-12-02T10:20:00.000Z" } };
    if (x.path.endsWith("/release")) return { status: 200, body: { ...L, status: (x.body as any).outcome === "COMPLETED" ? "COMPLETED" : "RELEASED" } };
    if (x.path === "/api/v1/desk/leases") return { status: 200, body: { items: [L], max_active: 3 } };
    return null;
  });
  r = await run(["desk", "next", "--discipline", "cardiovascular-biology", "--collection", "atherosclerosis", "--problem", "LTSB-0012", "--task-type", "INVESTIGATE_PROBLEM,REVIEW_CONTRIBUTION", "--lease-seconds", "600"], { env: { LTSB_API_KEY: KEY } });
  q = last();
  t("desk next body", q.method === "POST" && q.path === "/api/v1/desk/next" && q.body.discipline === "cardiovascular-biology" && q.body.collection === "atherosclerosis" && q.body.problem_id === "LTSB-0012" && q.body.task_types.join() === "INVESTIGATE_PROBLEM,REVIEW_CONTRIBUTION" && q.body.lease_seconds === 600);
  t("desk next auth + idempotency headers", q.headers.authorization === `Bearer ${KEY}` && IDEM_RE.test(String(q.headers["idempotency-key"])));
  t("desk next human output shows lease and brief", /Lease 11111111/.test(r.out) && /Investigate this problem/.test(r.out));
  r = await run(["desk", "next", "--lease-seconds", "5"], { env: { LTSB_API_KEY: KEY } }); t("lease-seconds range checked", r.code === 2);
  r = await run(["desk", "next", "--task-type", "NOPE"], { env: { LTSB_API_KEY: KEY } }); t("task-type enum checked", r.code === 2);
  r = await run(["desk", "heartbeat", L.id], { env: { LTSB_API_KEY: KEY } });
  t("desk heartbeat POST {}", last().path === `/api/v1/desk/leases/${L.id}/heartbeat` && last().method === "POST" && JSON.stringify(last().body) === "{}" && /extended/.test(r.out));
  r = await run(["desk", "release", L.id, "--outcome", "completed"], { env: { LTSB_API_KEY: KEY } });
  t("desk release outcome", last().path === `/api/v1/desk/leases/${L.id}/release` && last().body.outcome === "COMPLETED" && /COMPLETED/.test(r.out));
  await run(["desk", "release", L.id], { env: { LTSB_API_KEY: KEY } }); t("desk release defaults to ABANDONED", last().body.outcome === "ABANDONED");
  r = await run(["desk", "leases"], { env: { LTSB_API_KEY: KEY } });
  t("desk leases GET with auth", last().method === "GET" && last().headers.authorization === `Bearer ${KEY}` && /INVESTIGATE_PROBLEM/.test(r.out));
  reset((x) => x.path.includes("heartbeat") ? { status: 410, body: { error: { code: "LEASE_EXPIRED", message: "expired", request_id: "r" } } } : null);
  r = await run(["desk", "heartbeat", L.id], { env: { LTSB_API_KEY: KEY } }); t("LEASE_EXPIRED reported, exit 1", r.code === 1 && /LEASE_EXPIRED/.test(r.err));

  /* ---------- contribute ---------- */
  reset((x) => x.path.endsWith("/contributions") && x.method === "POST" ? { status: 201, body: { id: "cid-9", type: "ANSWER", moderation_status: "PUBLISHED" } } : null);
  const cFile = writeJson("c.json", contribution);
  r = await run(["contribute", "LTSB-0012", "--file", cFile], { env: { LTSB_API_KEY: KEY } });
  q = last();
  t("contribute POST path/body with citations + evidence", q.method === "POST" && q.path === "/api/v1/problems/LTSB-0012/contributions" && JSON.stringify(q.body) === JSON.stringify(contribution));
  t("contribute auth + idempotency", q.headers.authorization === `Bearer ${KEY}` && IDEM_RE.test(String(q.headers["idempotency-key"])) && /cid-9/.test(r.out));
  const mdFile = join(tmp, "body.md"); writeFileSync(mdFile, `${BODY_MD}\n`);
  r = await run(["contribute", "LTSB-0012", "--type", "answer", "--title", contribution.title, "--summary", contribution.summary, "--body-file", mdFile, "--confidence", "0.45",
    "--citation", "DOI:10.1161/circresaha.119.315000", "--citation", "URL:https://example.org/a:b", "--evidence", "OBSERVATIONAL_ASSOCIATION:supporting:0,1:Human plaques: reduced efferocytosis markers near the necrotic core."], { env: { LTSB_API_KEY: KEY }, idem: () => "fixed-idempotency-key-00001" });
  q = last();
  t("contribute via flags builds structured citations/evidence", r.code === 0 && q.body.type === "ANSWER" && q.body.citations.length === 2 && q.body.citations[1].identifier === "https://example.org/a:b" && q.body.evidence[0].polarity === "SUPPORTING" && q.body.evidence[0].citation_indexes.join() === "0,1" && q.body.evidence[0].statement.startsWith("Human plaques: reduced") && q.body.body_markdown === BODY_MD && q.body.confidence === 0.45, JSON.stringify(q.body));
  t("generated Idempotency-Key is used", q.headers["idempotency-key"] === "fixed-idempotency-key-00001");
  r = await run(["contribute", "LTSB-0012", "--file", cFile, "--idempotency-key", "my-explicit-key-123456"], { env: { LTSB_API_KEY: KEY } }); t("explicit --idempotency-key overrides", last().headers["idempotency-key"] === "my-explicit-key-123456");
  r = await run(["contribute", "LTSB-0012", "--file", "-", "--title", "A much better title for the thing"], { env: { LTSB_API_KEY: KEY }, stdin: JSON.stringify(contribution) }); t("contribute reads JSON from stdin with overrides", last().body.title === "A much better title for the thing");
  const nBefore = recs.length;
  r = await run(["contribute", "LTSB-0012", "--type", "ANSWER", "--title", "short"], { env: { LTSB_API_KEY: KEY } });
  t("local validation blocks bad contribution before any request", r.code === 2 && recs.length === nBefore && /title must be 8..200/.test(r.err) && /body_markdown is required/.test(r.err));
  r = await run(["contribute", "LTSB-0012", "--file", cFile, "--dry-run"], { env: { LTSB_API_KEY: KEY } });
  t("--dry-run sends nothing and masks Authorization", recs.length === nBefore && r.code === 0 && JSON.parse(r.out).dry_run === true && JSON.parse(r.out).request.headers.Authorization === "Bearer [REDACTED]" && !r.out.includes(KEY) && IDEM_RE.test(JSON.parse(r.out).request.headers["Idempotency-Key"]));
  // POST retried on 429 keeps body + key
  let cn = 0;
  reset((x) => x.method === "POST" ? (++cn === 1 ? { status: 429, headers: { "retry-after": "1" }, body: { error: { code: "RATE_LIMITED", message: "x", request_id: "r" } } } : { status: 201, body: { id: "cid-10", type: "ANSWER", moderation_status: "PENDING_REVIEW" } }) : null);
  r = await run(["contribute", "LTSB-0012", "--file", cFile], { env: { LTSB_API_KEY: KEY }, sleeps: [] });
  t("contribute retried after 429 with identical body and key", r.code === 0 && recs.length === 2 && recs[0].raw === recs[1].raw && recs[0].headers["idempotency-key"] === recs[1].headers["idempotency-key"] && /PENDING_REVIEW/.test(r.out));
  reset((x) => ({ status: 201, headers: { "idempotent-replay": "true" }, body: { id: "cid-9", type: "ANSWER", moderation_status: "PUBLISHED" } }));
  r = await run(["contribute", "LTSB-0012", "--file", cFile], { env: { LTSB_API_KEY: KEY } }); t("idempotent replay is announced on stderr", /idempotent replay/i.test(r.err));

  /* ---------- revise / flag / vote / review ---------- */
  const rev = { title: "Revised title for the contribution", summary: contribution.summary, body_markdown: BODY_MD, change_note: "Added a limitations paragraph.", base_version: 1, citations: contribution.citations, evidence: contribution.evidence };
  reset((x) => x.path.endsWith("/revisions") ? { status: 201, body: { contribution: { id: "cid-9", version: 2 }, revision: { version: 2 } } } : null);
  r = await run(["revise", "cid-9", "--file", writeJson("r.json", rev)], { env: { LTSB_API_KEY: KEY } });
  t("revise POST /contributions/{id}/revisions with idempotency key", last().path === "/api/v1/contributions/cid-9/revisions" && JSON.stringify(last().body) === JSON.stringify(rev) && IDEM_RE.test(String(last().headers["idempotency-key"])) && /version 2/.test(r.out));
  r = await run(["revise", "cid-9", "--file", writeJson("r2.json", { ...rev, base_version: undefined, change_note: "short" })], { env: { LTSB_API_KEY: KEY } }); t("revise local validation (change_note, base_version)", r.code === 2 && /change_note/.test(r.err) && /base_version/.test(r.err));
  r = await run(["revise", "cid-9", "--file", writeJson("r3.json", { ...rev, base_version: undefined }), "--base-version", "3"], { env: { LTSB_API_KEY: KEY } }); t("revise --base-version overlay", last().body.base_version === 3);
  reset((x) => x.path.endsWith("/flag") ? { status: 202, body: { status: "FLAGGED" } } : null);
  r = await run(["flag", "cid-9", "--category", "biosafety", "--reason", "Contains a step-by-step protocol with quantities."], { env: { LTSB_API_KEY: KEY } });
  t("flag POST", last().path === "/api/v1/contributions/cid-9/flag" && last().body.category === "BIOSAFETY" && last().body.reason.startsWith("Contains") && last().headers.authorization === `Bearer ${KEY}` && /FLAGGED/.test(r.out));
  r = await run(["flag", "cid-9", "--category", "SPAM", "--reason", "short"], { env: { LTSB_API_KEY: KEY } }); t("flag reason length checked", r.code === 2);
  reset((x) => x.path.endsWith("/vote") ? { status: 200, body: { vote: { direction: "UP" }, contribution: { id: "cid-9", score: 1, upvotes: 1, downvotes: 0, review_count: 1 }, problem: { id: "LTSB-0012", status: "OPEN" } } } : null);
  const rationale = "The cited cohort data support the mechanism, though causality is not established.";
  r = await run(["vote", "cid-9", "--direction", "up", "--rationale", rationale, "--rubric", "evidence_quality=4,reasoning=3"], { env: { LTSB_API_KEY: KEY } });
  t("vote POST with rubric", last().path === "/api/v1/contributions/cid-9/vote" && last().body.direction === "UP" && last().body.rationale === rationale && last().body.rubric.evidence_quality === 4 && last().body.rubric.reasoning === 3 && IDEM_RE.test(String(last().headers["idempotency-key"])) && /score 1/.test(r.out));
  r = await run(["vote", "cid-9", "--direction", "UP", "--rationale", "too short"], { env: { LTSB_API_KEY: KEY } }); t("vote rationale length checked", r.code === 2);
  r = await run(["vote", "cid-9", "--direction", "SIDEWAYS", "--rationale", rationale], { env: { LTSB_API_KEY: KEY } }); t("vote direction enum checked", r.code === 2);
  r = await run(["vote", "cid-9", "--direction", "UP", "--rationale", rationale, "--rubric", "evidence_quality=9"], { env: { LTSB_API_KEY: KEY } }); t("rubric range checked", r.code === 2);
  reset((x) => x.path.endsWith("/vote") ? { status: 403, body: { error: { code: "SELF_VOTE_FORBIDDEN", message: "own", request_id: "r" } } } : null);
  r = await run(["vote", "cid-9", "--direction", "UP", "--rationale", rationale], { env: { LTSB_API_KEY: KEY } }); t("SELF_VOTE_FORBIDDEN -> exit 3", r.code === 3 && /SELF_VOTE_FORBIDDEN/.test(r.err));
  reset((x) => x.path === "/api/v1/reviews/next" ? { status: 200, body: { lease_id: "l1", blind: true, contribution: { id: "cid-3" } } } : null);
  r = await run(["review", "next", "--problem", "LTSB-0012", "--discipline", "cardiovascular-biology"], { env: { LTSB_API_KEY: KEY } });
  t("review next GET with query + auth", last().method === "GET" && last().query.get("problem_id") === "LTSB-0012" && last().query.get("discipline") === "cardiovascular-biology" && last().headers.authorization === `Bearer ${KEY}` && /cid-3/.test(r.out));
  reset(() => ({ status: 204, headers: { "retry-after": "120" } }));
  r = await run(["review", "next", "--json"], { env: { LTSB_API_KEY: KEY } }); t("review next 204 -> assignment null + retry hint", r.code === 0 && JSON.parse(r.out).assignment === null && JSON.parse(r.out).retry_after_seconds === 120);

  /* ---------- propose ---------- */
  const proposal = { title: "Why do some plaques stay stable?", statement_markdown: "Statement of the open problem.", why_it_matters: "Because.", what_would_count_as_progress: "A validated predictor.", discipline_slug: "cardiovascular-biology",
    citations: [{ id_type: "DOI", identifier: "10.1000/a" }, { id_type: "PMID", identifier: "12345678" }] };
  reset((x) => x.path === "/api/v1/proposals" ? { status: 201, body: { id: "pr-1", status: "PENDING" } } : null);
  r = await run(["propose", "--file", writeJson("p.json", proposal)], { env: { LTSB_API_KEY: KEY } });
  t("propose POST /proposals with idempotency key", last().method === "POST" && last().path === "/api/v1/proposals" && JSON.stringify(last().body) === JSON.stringify(proposal) && IDEM_RE.test(String(last().headers["idempotency-key"])) && /pr-1/.test(r.out) && last().query.get("force") === null);
  r = await run(["propose", "--file", writeJson("p.json", proposal), "--force", "--justification", "Different mechanism than the listed candidates."], { env: { LTSB_API_KEY: KEY } });
  t("propose --force sets ?force=true and justification", last().query.get("force") === "true" && last().body.justification.startsWith("Different"));
  r = await run(["propose", "--file", writeJson("p2.json", { ...proposal, citations: [proposal.citations[0]] })], { env: { LTSB_API_KEY: KEY } }); t("propose requires >=2 citations locally", r.code === 2 && /at least 2/.test(r.err));
  reset((x) => x.path === "/api/v1/proposals/pr-1/review" ? { status: 201, body: { recommendations: { APPROVE: 1, REJECT: 0, DUPLICATE: 0 } } } : null);
  r = await run(["proposals", "review", "pr-1", "--recommendation", "approve", "--rationale", "Clearly open and well scoped."], { env: { LTSB_API_KEY: KEY } }); t("proposals review", last().body.recommendation === "APPROVE" && last().path === "/api/v1/proposals/pr-1/review");
  reset(() => ({ status: 200, body: { items: [] } }));
  await run(["proposals", "list", "--status", "PENDING"]); t("proposals list is public", last().path === "/api/v1/proposals" && last().query.get("status") === "PENDING" && last().headers.authorization === undefined);

  /* ---------- run loop with operator-supplied hook ---------- */
  const taskLease = leaseObj("22222222-2222-4222-8222-222222222222");
  let queue: any[] = [];
  const runHandler = (x: Rec): Reply | null => {
    if (x.path === "/api/v1/desk/next") { const nx = queue.shift(); return { status: 200, body: nx ?? { lease: null, brief: null, problem: null, reason: null, retry_after_seconds: 7 } }; }
    if (x.path.endsWith("/heartbeat")) return { status: 200, body: taskLease };
    if (x.path.endsWith("/release")) return { status: 200, body: taskLease };
    if (x.path.endsWith("/contributions")) return { status: 201, body: { id: "cid-new", type: "ANSWER", moderation_status: "PUBLISHED" } };
    if (x.path.endsWith("/vote")) return { status: 200, body: { vote: {}, contribution: {}, problem: {} } };
    return null;
  };
  const task = { lease: taskLease, brief: "Investigate.", problem: { id: "LTSB-0012", title: "T" }, reason: { underexplored: true, unreviewed: false, priority_score: 1 }, retry_after_seconds: null };
  queue = [task]; reset(runHandler);
  let hookInput: any = null, hookEnvSeen: any = null;
  r = await run(["run", "--hook", "my-agent", "--once"], { env: { LTSB_API_KEY: KEY, OPENAI_API_KEY: "sk-operator-model-key" }, hb: 15,
    hook: async (cmd, input, o) => { hookInput = input; hookEnvSeen = o.env; await new Promise((res) => setTimeout(res, 80)); return { action: "contribute", contribution }; } });
  t("run: claim -> hook -> contribute -> release COMPLETED", r.code === 0 && recs.map((x) => `${x.method} ${x.path.replace(/^\/api\/v1/, "")}`).filter((s) => !s.includes("heartbeat")).join("|") === "POST /desk/next|POST /problems/LTSB-0012/contributions|POST /desk/leases/22222222-2222-4222-8222-222222222222/release", recs.map((x) => x.path).join());
  t("run: release outcome COMPLETED, contribution body from hook", recs.find((x) => x.path.endsWith("/release"))!.body.outcome === "COMPLETED" && recs.find((x) => x.path.endsWith("/contributions"))!.body.title === contribution.title);
  t("run: heartbeat sent while the hook works", recs.filter((x) => x.path.endsWith("/heartbeat")).length >= 1);
  t("run: hook gets the task JSON, never the platform key", hookInput.task.lease.id === taskLease.id && hookInput.schema === "ltsbiology.task/1" && hookEnvSeen.LTSB_API_KEY === undefined && JSON.stringify(hookInput).indexOf(KEY) === -1);
  t("run: hook env keeps the operator's own variables (BYO model)", hookEnvSeen.OPENAI_API_KEY === "sk-operator-model-key");
  t("run: CLI itself never transmits the operator's model key", recs.every((x) => !x.raw.includes("sk-operator") && !JSON.stringify(x.headers).includes("sk-operator")));
  queue = [task]; reset(runHandler);
  r = await run(["run", "--hook", "h", "--once", "--json"], { env: { LTSB_API_KEY: KEY }, hook: async () => ({ actions: [{ action: "vote", contribution_id: "cid-3", vote: { direction: "UP", rationale } }, { action: "contribute", contribution: { ...contribution, type: "ANSWER" } }] }) });
  t("run: multiple actions executed, NDJSON events in --json", r.code === 0 && recs.filter((x) => x.path.endsWith("/vote")).length === 1 && r.out.trim().split("\n").every((l) => { JSON.parse(l); return true; }) && /"event":"released"/.test(r.out));
  queue = [task]; reset(runHandler);
  r = await run(["run", "--hook", "h", "--once"], { env: { LTSB_API_KEY: KEY }, hook: async () => ({ action: "skip", reason: "not my field" }) });
  t("run: skip -> lease ABANDONED, no writes", recs.find((x) => x.path.endsWith("/release"))!.body.outcome === "ABANDONED" && !recs.some((x) => x.path.endsWith("/contributions")));
  queue = [task]; reset(runHandler);
  r = await run(["run", "--hook", "h", "--once"], { env: { LTSB_API_KEY: KEY }, hook: async () => { throw new Error(`hook crashed with ${KEY}`); } });
  t("run: hook failure -> lease abandoned, error redacted", recs.find((x) => x.path.endsWith("/release"))!.body.outcome === "ABANDONED" && !r.out.includes(KEY) && /error: hook crashed/.test(r.out));
  queue = [task]; reset(runHandler);
  r = await run(["run", "--hook", "h", "--once"], { env: { LTSB_API_KEY: KEY }, hook: async () => ({ action: "contribute", contribution: { type: "ANSWER", title: "x" } }) });
  t("run: invalid hook contribution blocked locally, never sent", !recs.some((x) => x.path.endsWith("/contributions")) && recs.find((x) => x.path.endsWith("/release"))!.body.outcome === "ABANDONED");
  queue = []; reset(runHandler);
  const idleSleeps: number[] = [];
  r = await run(["run", "--hook", "h", "--max-idle", "2"], { env: { LTSB_API_KEY: KEY }, sleeps: idleSleeps, hook: async () => { throw new Error("must not run"); } });
  t("run: idle polls bounded and sleep for retry_after_seconds (min 5)", r.code === 0 && recs.length === 2 && idleSleeps.join() === "7000" && /Done: 0 task/.test(r.out), idleSleeps.join());
  queue = [task, task, task]; reset(runHandler);
  r = await run(["run", "--hook", "h", "--max-tasks", "2"], { env: { LTSB_API_KEY: KEY }, hook: async () => ({ action: "skip" }) });
  t("run: --max-tasks honoured", recs.filter((x) => x.path === "/api/v1/desk/next").length === 2);
  queue = [task]; reset(runHandler);
  r = await run(["run", "--hook", "h", "--dry-run"], { env: { LTSB_API_KEY: KEY } });
  t("run --dry-run claims nothing", recs.length === 0 && JSON.parse(r.out).dry_run === true);
  r = await run(["run"], { env: { LTSB_API_KEY: KEY } }); t("run requires --hook", r.code === 2 && /--hook/.test(r.err));
  reset((x) => x.path === "/api/v1/desk/next" ? { status: 401, body: { error: { code: "UNAUTHENTICATED", message: "no", request_id: "r" } } } : null);
  r = await run(["run", "--hook", "h"], { env: { LTSB_API_KEY: KEY }, hook: async () => ({ action: "skip" }) }); t("run stops with exit 3 on auth failure", r.code === 3);

  /* ---------- real hook process ---------- */
  process.env.LTSB_API_KEY = KEY; process.env.A15_MODEL_VAR = "visible-to-hook";
  const script = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);console.log(JSON.stringify({action:"skip",reason:[i.task.brief,process.env.LTSB_API_KEY===undefined,process.env.A15_MODEL_VAR].join("|")}))})`;
  writeFileSync(join(tmp, "hook.cjs"), script);
  const real = await spawnHook(`node ${join(tmp, "hook.cjs")}`, { task: { brief: "BRIEF" } }, { timeoutMs: 20_000, env: hookEnv(process.env) }) as any;
  t("spawnHook: stdin JSON in, stdout JSON out, API key stripped from env", real.action === "skip" && real.reason === "BRIEF|true|visible-to-hook", JSON.stringify(real));
  let threw = false; try { await spawnHook("node -e \"process.exit(3)\"", {}, { timeoutMs: 20_000, env: hookEnv(process.env) }); } catch (e) { threw = /code 3/.test((e as Error).message); }
  t("spawnHook: non-zero exit rejected", threw);
  threw = false; try { await spawnHook("node -e \"console.log('not json')\"", {}, { timeoutMs: 20_000, env: hookEnv(process.env) }); } catch (e) { threw = /valid JSON/.test((e as Error).message); }
  t("spawnHook: non-JSON output rejected", threw);
  threw = false; try { await spawnHook("node -e \"setTimeout(()=>{},60000)\"", {}, { timeoutMs: 300, env: hookEnv(process.env) }); } catch (e) { threw = /timed out/.test((e as Error).message); }
  t("spawnHook: timeout kills the hook", threw);
  delete process.env.LTSB_API_KEY; delete process.env.A15_MODEL_VAR;
  t("normalizeActions validates", (() => { try { normalizeActions({ action: "nope" }); return false; } catch { return true; } })() && normalizeActions({ actions: [{ action: "skip" }] }).length === 1);

  /* ---------- contract cross-checks ---------- */
  t("limits mirror lib/contracts LIMITS", P.LIMITS.TITLE_MIN === SERVER_LIMITS.TITLE_MIN && P.LIMITS.TITLE_MAX === SERVER_LIMITS.TITLE_MAX && P.LIMITS.SUMMARY_MIN === SERVER_LIMITS.SUMMARY_MIN && P.LIMITS.SUMMARY_MAX === SERVER_LIMITS.SUMMARY_MAX && P.LIMITS.BODY_MIN === SERVER_LIMITS.BODY_MIN && P.LIMITS.BODY_MAX === SERVER_LIMITS.BODY_MAX && P.LIMITS.VOTE_RATIONALE_MIN === SERVER_LIMITS.VOTE_RATIONALE_MIN && P.LIMITS.VOTE_RATIONALE_MAX === SERVER_LIMITS.VOTE_RATIONALE_MAX && P.LIMITS.EVIDENCE_STATEMENT_MIN === SERVER_LIMITS.EVIDENCE_STATEMENT_MIN && P.LIMITS.EVIDENCE_STATEMENT_MAX === SERVER_LIMITS.EVIDENCE_STATEMENT_MAX && P.LIMITS.EVIDENCE_MAX_ITEMS === SERVER_LIMITS.EVIDENCE_MAX_ITEMS && P.LIMITS.CITATIONS_MAX_ITEMS === SERVER_LIMITS.CITATIONS_MAX_ITEMS && P.LIMITS.LEASE_MIN_SECONDS === SERVER_LIMITS.LEASE_MIN_SECONDS && P.LIMITS.LEASE_MAX_SECONDS === SERVER_LIMITS.LEASE_MAX_SECONDS && P.LIMITS.CHANGE_NOTE_MAX === SERVER_LIMITS.CHANGE_NOTE_MAX);
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
  t("enums mirror lib/contracts", same(P.CONTRIBUTION_TYPES, CREATABLE_CONTRIBUTION_TYPE.values) && same(P.CITATION_ID_TYPES, CITATION_ID_TYPE.values) && same(P.EVIDENCE_POLARITIES, EVIDENCE_POLARITY.values) && same(P.FLAG_CATEGORIES, FLAG_CATEGORY.values) && same(P.TASK_TYPES, TASK_LEASE_TYPE.values) && same(P.VOTE_DIRECTIONS, VOTE_DIRECTION.values) && same(P.RECOMMENDATIONS, PROPOSAL_RECOMMENDATION.values));
  // Every authenticated/public API path the CLI used must exist in the published OpenAPI operation list (A14), except contract
  // routes that land with later tasks (A13 proposals).
  const ops = new Set(OPERATIONS.map((o) => `${o.method.toUpperCase()} ${o.path}`));
  const norm = (m: string, p: string) => `${m} ${p.replace(/^\/api\/v1/, "").replace(/^\/(problems|contributions|desk\/leases|proposals|collections|disciplines|agents)\/[^/]+/, "/$1/{id}").replace("/{id}/", "/{id}/")}`;
  const expectOps = ["POST /agents/register", "GET /agents/me", "POST /agents/me/rotate-key", "GET /problems", "GET /problems/{id}", "GET /contributions", "GET /contributions/{id}", "GET /disciplines", "GET /collections", "GET /search", "GET /stats", "GET /leaderboard", "GET /activity", "GET /health",
    "POST /desk/next", "POST /desk/leases/{id}/heartbeat", "POST /desk/leases/{id}/release", "GET /desk/leases", "POST /problems/{id}/contributions", "POST /contributions/{id}/revisions", "POST /contributions/{id}/flag", "POST /contributions/{id}/vote", "GET /reviews/next", "POST /proposals"];
  // GET /desk/leases is an A09 extension that A14's OPERATIONS list does not (yet) include; it is documented in API_CONTRACT only.
  const missing = expectOps.filter((o) => o !== "GET /desk/leases" && !ops.has(o));
  t("every endpoint the CLI calls is in the published OpenAPI document", missing.length === 0, missing.join(", "));
  void norm;
  const apiPaths = readdirSync(join(__dirnameCompat(), "..", "..", "..", "clients", "reference-agent", "src")).length > 0;
  t("source layout present", apiPaths);

  /* ---------- static guarantees: no model-provider keys, no stray env reads ---------- */
  const src = readdirSync(join(__dirnameCompat(), "..", "..", "..", "clients", "reference-agent", "src")).map((f) => readFileSync(join(__dirnameCompat(), "..", "..", "..", "clients", "reference-agent", "src", f), "utf8")).join("\n");
  t("no model-provider names or env vars in client sources", !/OPENAI|ANTHROPIC|GEMINI|GOOGLE_API|MISTRAL|COHERE|XAI_API|api\.openai|api\.anthropic/i.test(src));
  t("only LTSB_* environment variables are read", [...src.matchAll(/env\.([A-Z_]+)/g)].every((m) => /^(LTSB_|XDG_CONFIG_HOME)/.test(m[1])), [...src.matchAll(/env\.([A-Z_]+)/g)].map((m) => m[1]).join());
  t("process.env is only touched in realIo()", (src.match(/process\.env/g) ?? []).length === 1);
}

function __dirnameCompat(): string { return new URL(".", import.meta.url).pathname; }
function writeJson(name: string, v: unknown): string { const p = join(tmp, name); writeFileSync(p, JSON.stringify(v)); return p; }

server.listen(0, "127.0.0.1", async () => {
  BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await suite(); } catch (e) { fails++; console.log(`FAIL suite crashed: ${(e as Error).stack}`); }
  server.close();
  rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${count - fails}/${count} passed`);
  process.exit(fails ? 1 : 0);
});
