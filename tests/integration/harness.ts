/**
 * A18 integration harness.
 *
 *  - Supabase emulation: `SUPABASE_URL=https://ltsb-a18.supabase.co`. Every `fetch` to `<SUPABASE_URL>/rest/v1/*` made by
 *    the production code (lib/db, worker/health, ...) is forwarded to the REAL PostgREST started by run.sh, with the same
 *    key semantics as Supabase's gateway: the secret key becomes a `service_role` JWT, the publishable key stays `anon`.
 *    No database logic is mocked: every RPC, view, RLS rule, grant and constraint runs inside PostgreSQL 17.
 *  - In-process HTTP: `dispatch(Request)` routes `https://ltsb.test/...` to the real App Router handlers
 *    (`app/**\/route.ts`) exactly as Next.js would (params passed as a Promise). The same dispatcher backs `fetch` for
 *    the reference agent CLI, so it talks to the real routes too.
 *  - Hermetic: any other outbound fetch throws.
 */
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
export const SITE = "https://ltsb.test";
export const SUPABASE_URL = "https://ltsb-a18.supabase.co";
const rand = () => crypto.randomUUID().replace(/-/g, "");
export const SECRET_KEY = `sb_secret_a18${rand()}`;
export const PUBLISHABLE_KEY = `sb_publishable_a18${rand()}`;

const PGRST = process.env.A18_PGRST_URL ?? "";
export const JWT_SECRET = process.env.A18_JWT_SECRET ?? "";
export const DB = process.env.A18_DB ?? "";
if (!PGRST || !JWT_SECRET || !DB) {
  console.error("Run through tests/integration/run.sh (needs A18_PGRST_URL, A18_JWT_SECRET, A18_DB).");
  process.exit(2);
}

Object.assign(process.env, {
  SUPABASE_URL,
  SUPABASE_SECRET_KEY: SECRET_KEY,
  SUPABASE_SERVICE_ROLE_KEY: SECRET_KEY,
  SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
  SUPABASE_ANON_KEY: PUBLISHABLE_KEY,
  SUPABASE_JWT_SECRET: JWT_SECRET,
  LTSB_IP_SALT: `a18-salt-${rand()}`,
  LTSB_KEY_ENV: "test",
  NEXT_PUBLIC_SITE_URL: SITE,
});

/* ------------------------------------------------------------------ JWT (HS256, Supabase-compatible) */
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
export async function hs256(claims: Record<string, unknown>, secret = JWT_SECRET): Promise<string> {
  const input = `${b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64u(JSON.stringify(claims))}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input)));
  return `${input}.${b64u(sig)}`;
}
export async function adminJwt(sub: string, opts: { aal?: string; email?: string; expIn?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return hs256({
    sub, aud: "authenticated", role: "authenticated", aal: opts.aal ?? "aal2", iss: `${SUPABASE_URL}/auth/v1`,
    iat: now, exp: now + (opts.expIn ?? 3600), email: opts.email ?? "owner@a18.invalid", session_id: crypto.randomUUID(),
  });
}

/* ------------------------------------------------------------------ fetch interception */
const realFetch = globalThis.fetch.bind(globalThis);
let serviceJwt = "";
export const stats = { rest: 0, rpc: new Map<string, number>(), site: 0 };

async function forwardToPostgrest(url: URL, init: RequestInit | undefined, req?: Request): Promise<Response> {
  const headers = new Headers(init?.headers ?? req?.headers);
  const apikey = headers.get("apikey");
  if (apikey === SECRET_KEY) {
    if (!serviceJwt) serviceJwt = await hs256({ role: "service_role", iss: "supabase", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 86400 });
    headers.set("authorization", `Bearer ${serviceJwt}`);
  } else if (apikey === PUBLISHABLE_KEY) {
    if ((headers.get("authorization") ?? "") === `Bearer ${PUBLISHABLE_KEY}`) headers.delete("authorization");
  } else {
    return new Response(JSON.stringify({ message: "No API key found in request" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  headers.delete("apikey");
  stats.rest++;
  const m = /^\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url.pathname);
  if (m) stats.rpc.set(m[1], (stats.rpc.get(m[1]) ?? 0) + 1);
  const target = `${PGRST}${url.pathname.replace(/^\/rest\/v1/, "")}${url.search}`;
  const method = init?.method ?? req?.method ?? "GET";
  const body = init?.body ?? (req && method !== "GET" && method !== "HEAD" ? await req.text() : undefined);
  return realFetch(target, { method, headers, body: body as BodyInit | undefined, signal: init?.signal ?? undefined });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : undefined;
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === SUPABASE_URL && url.pathname.startsWith("/rest/v1/")) return forwardToPostgrest(url, init, req);
  if (url.origin === SITE) {
    stats.site++;
    const r = req ?? new Request(url, init);
    return dispatch(init && req ? new Request(req, init) : r);
  }
  throw new Error(`A18 harness: outbound fetch blocked (${url.origin})`);
}) as typeof fetch;

/* ------------------------------------------------------------------ App Router dispatcher */
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
interface RouteEntry { re: RegExp; names: string[]; file: string; mod?: Record<string, Handler> }
const routes: RouteEntry[] = [];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (e === "route.ts") out.push(p);
  }
  return out;
}
for (const file of walk(join(ROOT, "app"))) {
  const segs = relative(join(ROOT, "app"), file).split(sep).slice(0, -1).filter((s) => !/^\(.*\)$/.test(s));
  const names: string[] = [];
  const pattern = segs.map((s) => {
    const m = /^\[([a-z_]+)\]$/i.exec(s);
    if (m) { names.push(m[1]); return "([^/]+)"; }
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("/");
  routes.push({ re: new RegExp(`^/${pattern}$`), names, file });
}
// static segments win over dynamic ones (as in Next.js)
routes.sort((a, b) => a.names.length - b.names.length || b.re.source.length - a.re.source.length);
export const routeCount = () => routes.length;

export async function dispatch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  for (const r of routes) {
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    r.mod ??= (await import(pathToFileURL(r.file).href)) as Record<string, Handler>;
    const h = r.mod[req.method] ?? (req.method === "HEAD" ? r.mod.GET : undefined);
    if (!h) return new Response(null, { status: 405 });
    const params: Record<string, string> = {};
    r.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1])));
    return h(req, { params: Promise.resolve(params) });
  }
  return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "No route." } }), { status: 404 });
}

/* ------------------------------------------------------------------ HTTP helpers */
export type J = Record<string, any>;
export interface Res { status: number; headers: Headers; json: J; text: string }
export interface CallOpts { key?: string | null; jwt?: string | null; body?: unknown; raw?: string; idem?: string | null; ip?: string; headers?: Record<string, string> }

export async function api(method: string, path: string, o: CallOpts = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.jwt) headers.authorization = `Bearer ${o.jwt}`;
  if (o.idem) headers["idempotency-key"] = o.idem;
  headers["cf-connecting-ip"] = o.ip ?? (o.key ? `test-${o.key.slice(-12)}` : o.jwt ? "198.51.100.11" : "198.51.100.10");
  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
    body = o.raw ?? (o.body === undefined ? "" : JSON.stringify(o.body));
    headers["content-type"] ??= "application/json";
  } else if (method === "DELETE" && o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] ??= "application/json";
  }
  const res = await dispatch(new Request(`${SITE}${path}`, { method, headers, body }));
  const text = res.status === 204 || res.status === 304 ? "" : await res.text();
  let json: J = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
  return { status: res.status, headers: res.headers, json, text };
}
export const idem = () => `a18-${rand()}`;

/* ------------------------------------------------------------------ SQL helper (assertions + test fixtures only) */
export function psql(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("psql", ["-X", "-Atq", "-v", "ON_ERROR_STOP=1", "-d", DB], { env: process.env });
    let out = ""; let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim()))));
    p.stdin.end(sql);
  });
}

/* ------------------------------------------------------------------ scenario bookkeeping */
export interface ScenarioResult { id: string; title: string; checks: number; failed: string[]; ms: number; error?: string }
export const results: ScenarioResult[] = [];
let current: ScenarioResult | null = null;

export function check(name: string, cond: boolean, info?: unknown): boolean {
  if (!current) throw new Error("check outside scenario");
  current.checks++;
  if (!cond) {
    let extra = "";
    if (info !== undefined) { try { extra = ` :: ${JSON.stringify(info).slice(0, 600)}`; } catch { extra = " :: (unserialisable)"; } }
    current.failed.push(`${name}${extra}`);
  }
  return cond;
}

export async function scenario(id: string, title: string, fn: () => Promise<void>): Promise<void> {
  current = { id, title, checks: 0, failed: [], ms: 0 };
  const t0 = Date.now();
  try { await fn(); } catch (e) { current.error = e instanceof Error ? `${e.name}: ${e.message}\n${e.stack?.split("\n").slice(1, 4).join("\n")}` : String(e); }
  current.ms = Date.now() - t0;
  const ok = current.failed.length === 0 && !current.error && current.checks > 0;
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${title} (${current.checks} checks, ${current.ms} ms)`);
  for (const f of current.failed) console.log(`     x ${f}`);
  if (current.error) console.log(`     ! ${current.error}`);
  results.push(current);
  current = null;
}
