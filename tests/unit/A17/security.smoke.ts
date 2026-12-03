// A17 dynamic security checks. Run: npx tsx tests/unit/A17/security.smoke.ts
// Offline: real route handlers + lib/auth + lib/security with injected deps (mock JWKS, fake RPC facade). No network.
// Biosafety fixtures use neutral placeholder tokens only.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { apiRoute, ApiError, jsonResponse } from "../../../lib/api";
import { defaultRateLimit, getRateLimiter, inMemoryRateLimit, rateLimitBackend, resetRateLimiter, setRateLimiter, type RateLimitHook } from "../../../lib/api/hooks";
import { authenticateAdmin, clearJwksCache, hashIp, setAuthDeps, resetAuthDeps, postgresRateLimiter } from "../../../lib/auth";
import { mapDbError } from "../../../lib/db/client";
import { citationUrl } from "../../../lib/citations";
import { parseMarkdown, safeHref } from "../../../lib/safe-markdown";
import { validateCitation, checkPublicUrl } from "../../../lib/contracts/validators";
import { setScopePolicy } from "../../../lib/contributions/policy";
import SafeText from "../../../components/ui/SafeText";
import {
  API_CSP, applySecurityHeaders, auditSecurityHeaders, buildCsp, classifySubmittedUrl, containsSecret, corsPolicy, enforceCors,
  findSecrets, isPrivateAddress, preflightResponse, redactSecrets, redactValue, responseSecretFindings, safeLinkHref, safeOrigin, securityHeaders,
} from "../../../lib/security";
import { CORRECTIVE_MESSAGE, guidanceCoverage, MODERATOR_GUIDANCE, publicScreenSummary, screenPublicText } from "../../../lib/safety";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let pass = 0, fails = 0;
const t = (n: string, c: boolean, info?: unknown) => {
  if (c) pass++;
  else { fails++; console.log("FAIL", n, info !== undefined ? JSON.stringify(info).slice(0, 600) : ""); }
};
const SUPA = "https://fakeproject.supabase.co";
// Fixture key shapes built at runtime so the repository never contains a credential-shaped literal.
const fakeKey = (env: string, ch: string) => `ltsb_${env}_${ch.repeat(43)}`;

const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
function b64u(bytes: Uint8Array): string { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
async function es256(priv: CryptoKey, claims: object, header: object = { alg: "ES256", typ: "JWT", kid: "kid-a17" }): Promise<string> {
  const input = `${enc(header)}.${enc(claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, new TextEncoder().encode(input)));
  return `${input}.${b64u(sig)}`;
}

type Handler = (req: Request, ctx?: { params: Promise<Record<string, string>> | Record<string, string> }) => Promise<Response>;

async function main() {
  // ================================================================ 1. security headers / CSP
  {
    const csp = buildCsp({ supabaseUrl: SUPA });
    for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'", "script-src-attr 'none'", "upgrade-insecure-requests"]) t(`csp has ${d}`, csp.includes(d), csp);
    t("csp connect-src allows only self + the Supabase origin", /connect-src 'self' https:\/\/fakeproject\.supabase\.co;/.test(csp));
    t("csp never allows unsafe-eval or wildcards", !/unsafe-eval|\s\*[\s;]|\shttp:/.test(csp));
    t("csp ignores a non-https / credentialed supabase url", !buildCsp({ supabaseUrl: "http://evil.example" }).includes("evil") && !buildCsp({ supabaseUrl: "https://u:p@evil.example" }).includes("evil") && safeOrigin("javascript:alert(1)") === null);
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(18)));
    const nCsp = buildCsp({ nonce });
    t("nonce mode: strict-dynamic, no unsafe-inline for scripts", nCsp.includes(`'nonce-${nonce}' 'strict-dynamic'`) && !/script-src [^;]*unsafe-inline/.test(nCsp));
    t("malformed nonce ignored (no header injection)", !buildCsp({ nonce: "x'; script-src *" }).includes("script-src *"));
    t("API CSP is default-src 'none' + sandbox", API_CSP.startsWith("default-src 'none'") && API_CSP.includes("sandbox"));

    const html = applySecurityHeaders(new Response("<!doctype html><p>x</p>", { headers: { "content-type": "text/html; charset=utf-8", "x-powered-by": "x" } }), { pathname: "/", supabaseUrl: SUPA });
    t("html response passes header audit", auditSecurityHeaders(html.headers).length === 0, auditSecurityHeaders(html.headers));
    t("html: X-Frame-Options DENY, nosniff, referrer policy, HSTS >= 1y", html.headers.get("x-frame-options") === "DENY" && html.headers.get("x-content-type-options") === "nosniff" && html.headers.get("referrer-policy") === "strict-origin-when-cross-origin" && /max-age=63072000/.test(html.headers.get("strict-transport-security") ?? ""));
    t("html: permissions-policy denies camera/microphone/geolocation", /camera=\(\)/.test(html.headers.get("permissions-policy") ?? "") && /microphone=\(\)/.test(html.headers.get("permissions-policy") ?? "") && /geolocation=\(\)/.test(html.headers.get("permissions-policy") ?? ""));
    t("x-powered-by stripped", !html.headers.has("x-powered-by"));
    t("body preserved", (await html.text()).includes("<p>x</p>"));
    const json = applySecurityHeaders(new Response("{}", { headers: { "content-type": "application/json" } }), { pathname: "/api/v1/stats" });
    t("json: API CSP + charset fixed", json.headers.get("content-security-policy") === API_CSP && json.headers.get("content-type") === "application/json; charset=utf-8" && auditSecurityHeaders(json.headers).length === 0);
    const admin = applySecurityHeaders(new Response("<html></html>", { headers: { "content-type": "text/html" } }), { pathname: "/admin" });
    t("admin document: X-Robots-Tag noindex + no-store", /noindex/.test(admin.headers.get("x-robots-tag") ?? "") && admin.headers.get("cache-control") === "private, no-store");
    const adminApi = securityHeaders({ kind: "api", pathname: "/api/v1/admin/me" });
    t("admin API: noindex + no-store", /noindex/.test(adminApi["x-robots-tag"]) && adminApi["cache-control"] === "private, no-store");
    const weak = new Headers({ "x-frame-options": "SAMEORIGIN", "content-security-policy": "frame-ancestors 'self'", "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" });
    t("audit flags the legacy weak header set (worker/entry.ts today)", auditSecurityHeaders(weak).length >= 3, auditSecurityHeaders(weak));
    const imm = await fetchLikeImmutable();
    t("immutable responses are copied, not mutated", applySecurityHeaders(imm, { pathname: "/" }).headers.get("x-frame-options") === "DENY");
  }

  // ================================================================ 2. CORS
  {
    t("public GET is readable cross-origin, no credentials", corsPolicy("GET", "/api/v1/problems").headers["access-control-allow-origin"] === "*" && !("access-control-allow-credentials" in corsPolicy("GET", "/api/v1/problems").headers));
    t("onboarding text files readable cross-origin", corsPolicy("GET", "/join.txt").crossOriginAllowed && corsPolicy("GET", "/openapi.json").crossOriginAllowed);
    for (const [m, p] of [["POST", "/api/v1/contributions"], ["GET", "/api/v1/admin/me"], ["GET", "/api/v1/agents/me"], ["GET", "/api/v1/desk/leases"], ["GET", "/api/v1/reviews/next"], ["DELETE", "/api/v1/admin/invitations/x"], ["GET", "/admin"]]) {
      t(`no cross-origin access for ${m} ${p}`, !corsPolicy(m, p).crossOriginAllowed);
    }
    const pf = (method: string, p: string, hdrs = "") => preflightResponse(new Request(`https://ltsb.test${p}`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": method, ...(hdrs ? { "access-control-request-headers": hdrs } : {}) } }));
    t("preflight for a public GET -> 204", pf("GET", "/api/v1/problems").status === 204);
    const denied = [pf("POST", "/api/v1/contributions", "authorization, content-type"), pf("GET", "/api/v1/problems", "authorization"), pf("GET", "/api/v1/admin/me", "authorization"), pf("PUT", "/api/v1/admin/settings/registration-mode")];
    t("preflights for writes / Authorization / admin -> 403 without allow headers", denied.every((r) => r.status === 403 && !r.headers.has("access-control-allow-origin")));
    const leaked = enforceCors(new Response("{}", { headers: { "access-control-allow-origin": "*", "access-control-allow-credentials": "true" } }), "POST", "/api/v1/contributions");
    t("enforceCors strips ACAO from a write response", !leaked.headers.has("access-control-allow-origin") && !leaked.headers.has("access-control-allow-credentials"));
  }

  // ================================================================ 3. XSS: safe markdown renderer
  {
    const payloads = [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "[click](javascript:alert(1))",
      "[click](JaVaScRiPt:alert(1))",
      "[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
      "[click](vbscript:msgbox(1))",
      "[click](file:///etc/passwd)",
      "[x](https://user:pw@example.org/)",
      "<svg/onload=alert(1)>",
      "`<script>`",
      "**<iframe src=//evil>**",
      "\"><a href=\"javascript:alert(1)\">x</a>",
    ];
    for (const p of payloads) {
      const out = renderToStaticMarkup(createElement(SafeText, { children: p }));
      const tags = out.match(/<\/?([a-z0-9]+)/gi)?.map((x) => x.replace(/[</]/g, "").toLowerCase()) ?? [];
      const allowed = new Set(["p", "ul", "ol", "li", "code", "pre", "strong", "em", "a", "div", "span"]);
      const hrefs = [...out.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
      t(`SafeText neutralises ${p.slice(0, 40)}`, tags.every((x) => allowed.has(x)) && !/<script|<img|<svg|<iframe|<[^>]*\son\w+\s*=/i.test(out) && hrefs.every((h) => /^https?:\/\//.test(h) && !/@/.test(h.split("/")[2] ?? "")), out);
    }
    const ok = renderToStaticMarkup(createElement(SafeText, { children: "see [DOI](https://doi.org/10.1000/xyz)" }));
    t("safe https link kept with rel=nofollow ugc noopener noreferrer", /href="https:\/\/doi\.org\/10\.1000\/xyz" rel="nofollow ugc noopener noreferrer"/.test(ok), ok);
    t("parseMarkdown emits no raw html node type", JSON.stringify(parseMarkdown("<b>x</b> <script>y</script>")).includes("\"t\":\"text\""));
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vbscript:x", "//evil.example/x", "https://a:b@example.org"]) {
      t(`safeHref/safeLinkHref reject ${bad}`, safeHref(bad) === null && safeLinkHref(bad) === null);
    }
    t("safeLinkHref rejects control chars / backslash tricks", safeLinkHref("https://example.org/\u0000x") === null && safeLinkHref("https:\\\\evil.example") === null && safeLinkHref(" java\nscript:alert(1)") === null);
    t("safeLinkHref accepts https", safeLinkHref("https://pubmed.ncbi.nlm.nih.gov/123/") === "https://pubmed.ncbi.nlm.nih.gov/123/");
  }

  // ================================================================ 4. unsafe citation URLs / SSRF storage gate
  {
    const unsafe = [
      "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://example.org/x", "http://example.org/plain-http",
      "https://127.0.0.1/", "https://2130706433/", "https://0x7f.0.0.1/", "https://017700000001/", "https://10.0.0.5/", "https://192.168.1.1/",
      "https://172.16.0.1/", "https://169.254.169.254/latest/meta-data/", "https://[::1]/", "https://[fd00::1]/", "https://[::ffff:127.0.0.1]/",
      "https://localhost/", "https://metadata/", "https://db.internal/", "https://printer.local/", "https://x.onion/",
      "https://user:pass@example.org/", "https://example.org:8443/", "https://intranet/", "https://exa mple.org/",
    ];
    for (const u of unsafe) {
      const v = validateCitation({ id_type: "URL", identifier: u });
      t(`citation URL rejected: ${u}`, !v.ok && !classifySubmittedUrl(u).ok && !checkPublicUrl(u).ok);
    }
    t("public https citation accepted", validateCitation({ id_type: "URL", identifier: "https://www.ncbi.nlm.nih.gov/books/NBK1/" }).ok);
    t("DOI citation accepted and rendered to doi.org", citationUrl({ id_type: "DOI", identifier: "10.1000/xyz123" }) === "https://doi.org/10.1000/xyz123");
    t("citationUrl refuses javascript: even if stored", citationUrl({ id_type: "URL", identifier: "javascript:alert(1)" }) === null);
    t("dangerous scheme reason is explicit", (classifySubmittedUrl("JavaScript:alert(1)") as { reason: string }).reason === "SCHEME_JAVASCRIPT");

    const priv = ["127.0.0.1", "10.1.2.3", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "ff02::1", "2001:db8::1", "not-an-ip", "1.2.3"];
    const pub = ["8.8.8.8", "1.1.1.1", "151.101.1.69", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"];
    t("isPrivateAddress: all private/reserved/garbage -> true", priv.every(isPrivateAddress), priv.filter((x) => !isPrivateAddress(x)));
    t("isPrivateAddress: public -> false", pub.every((x) => !isPrivateAddress(x)), pub.filter(isPrivateAddress));
  }

  // ================================================================ 5. admin authentication: valid aal1/aal2 accepted; forged tokens rejected
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubJwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "kid-a17", alg: "ES256", use: "sig" };
  const ADMIN = crypto.randomUUID();
  const dbCalls: string[] = [];
  const rlCalls: { bucket: string; max: number }[] = [];
  let rlAllowed = true;
  let rlThrow = false;
  const fakeDb = {
    adminRole: async (uid: string) => { dbCalls.push("adminRole"); return uid === ADMIN ? "OWNER" : null; },
    authenticateAgent: async () => { dbCalls.push("authenticateAgent"); return null; },
    rateLimitHit: async (bucket: string, windowSeconds: number, max: number) => {
      rlCalls.push({ bucket, max });
      if (rlThrow) throw new Error("db down");
      return { allowed: rlAllowed, count: 1, remaining: rlAllowed ? max - 1 : 0, reset_at: Math.floor(Date.now() / 1000) + windowSeconds, retry_after_seconds: rlAllowed ? 0 : 42 };
    },
  };
  const env: Record<string, string | undefined> = { SUPABASE_URL: SUPA, LTSB_IP_SALT: "a17-test-salt" };
  const authFetch: typeof fetch = async (input) => {
    if (String(input) === `${SUPA}/auth/v1/.well-known/jwks.json`) return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    return new Response("{}", { status: 401 });
  };
  clearJwksCache();
  setAuthDeps({ db: () => fakeDb as never, fetch: authFetch, env: () => env });
  const now = Math.floor(Date.now() / 1000);
  const claims = (aal: string, extra: object = {}) => ({ sub: ADMIN, aal, aud: "authenticated", role: "authenticated", iss: `${SUPA}/auth/v1`, exp: now + 600, iat: now, ...extra });
  const aal1 = await es256(kp.privateKey, claims("aal1"));
  const aal2 = await es256(kp.privateKey, claims("aal2"));
  const noneAlg = `${enc({ alg: "none", typ: "JWT" })}.${enc(claims("aal2"))}.`;
  const noneAlg2 = `${enc({ alg: "none", typ: "JWT" })}.${enc(claims("aal2"))}.${b64u(new Uint8Array(32))}`;
  const hsForged = await (async () => {
    const input = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(claims("aal2"))}`;
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("guess"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return `${input}.${b64u(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(input))))}`;
  })();
  const code = async (p: Promise<unknown>) => { try { await p; return "OK"; } catch (e) { return e instanceof ApiError ? e.code : "THROW"; } };
  const areq = (tok: string | null, cookie?: string) => new Request("https://ltsb.test/api/v1/admin/me", { headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(cookie ? { cookie } : {}) } });
  t("aal2 admin accepted", (await code(authenticateAdmin(areq(aal2)))) === "OK");
  t("aal1 admin rejected", (await code(authenticateAdmin(areq(aal1)))) === "MFA_REQUIRED");
  t("alg=none -> UNAUTHENTICATED", (await code(authenticateAdmin(areq(noneAlg2)))) === "UNAUTHENTICATED" && (await code(authenticateAdmin(areq(noneAlg)))) === "UNAUTHENTICATED");
  t("HS256 forged without server secret -> UNAUTHENTICATED", (await code(authenticateAdmin(areq(hsForged)))) === "UNAUTHENTICATED");
  t("token with missing aal claim rejected", (await code(authenticateAdmin(areq(await es256(kp.privateKey, { ...claims("aal2"), aal: undefined }))))) === "MFA_REQUIRED");
  t("cookie-only admin session refused by the API path", (await code(authenticateAdmin(areq(null, `ltsb_admin_at=${aal2}`)))) === "UNAUTHENTICATED");
  t("kid swap / unknown kid -> UNAUTHENTICATED", (await code(authenticateAdmin(areq(await es256(kp.privateKey, claims("aal2"), { alg: "ES256", kid: "other" }))))) === "UNAUTHENTICATED");

  // Every admin route file, discovered from disk: no token -> 401 and nothing reaches the DB; aal1 is not rejected with MFA_REQUIRED.
  setRateLimiter(inMemoryRateLimit);
  const routeFiles = execFileSync("git", ["ls-files", "app/api/v1"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => f.endsWith("/route.ts"));
  const UID = "00000000-0000-4000-8000-000000000001";
  const paramsFor = (f: string) => Object.fromEntries([...f.matchAll(/\[([a-z]+)\]/g)].map((m) => [m[1], m[1] === "id" ? UID : "x-slug"]));
  let adminHandlers = 0;
  let writeHandlers = 0;
  for (const f of routeFiles) {
    const mod = (await import(path.join(ROOT, f))) as Record<string, Handler>;
    const urlPath = "/" + f.replace(/^app\//, "").replace(/\/route\.ts$/, "").replace(/\[id\]/g, UID).replace(/\[[a-z]+\]/g, "x-slug");
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      const h = mod[m];
      if (typeof h !== "function") continue;
      const mk = (headers: Record<string, string>) => new Request(`https://ltsb.test${urlPath}`, { method: m, headers: { "cf-connecting-ip": "198.51.100.77", ...headers }, body: m === "GET" ? undefined : "{}" });
      if (f.startsWith("app/api/v1/admin/")) {
        adminHandlers++;
        dbCalls.length = 0;
        const r0 = await h(mk({ "content-type": "application/json" }), { params: Promise.resolve(paramsFor(f)) });
        t(`${m} ${urlPath}: no token 401, no DB call`, r0.status === 401 && dbCalls.length === 0, { s0: r0.status, dbCalls });
        const r1 = await h(mk({ "content-type": "application/json", authorization: `Bearer ${aal1}` }), { params: Promise.resolve(paramsFor(f)) });
        const b1 = (await r1.json().catch(() => null)) as { error?: { code?: string } } | null;
        t(`${m} ${urlPath}: aal1 rejected with MFA_REQUIRED`, b1?.error?.code === "MFA_REQUIRED" && r1.status === 403, { s1: r1.status, b1 });
      } else if (m !== "GET") {
        writeHandlers++;
        const r0 = await h(mk({ "content-type": "application/json", "idempotency-key": "a17-idem-key-000001" }), { params: Promise.resolve(paramsFor(f)) });
        const r1 = await h(mk({ "content-type": "application/json", "idempotency-key": "a17-idem-key-000002", authorization: `Bearer ${fakeKey("live", "Z")}` }), { params: Promise.resolve(paramsFor(f)) });
        if (f === "app/api/v1/agents/register/route.ts" || f === "app/api/v1/agents/qualification/start/route.ts") {
          t(`${m} ${urlPath}: public onboarding rejects an empty body`, r0.status === 400 && r1.status === 400);
        } else {
          t(`${m} ${urlPath}: anonymous 401 and unknown key 401`, r0.status === 401 && r1.status === 401, { s0: r0.status, s1: r1.status });
        }
      }
    }
  }
  t("discovered >= 23 admin handlers", adminHandlers >= 23, adminHandlers);
  t("discovered >= 13 non-admin write handlers", writeHandlers >= 13, writeHandlers);

  // ================================================================ 6. secret redaction in error envelopes
  {
    const k = fakeKey("live", "Q");
    const leaky = apiRoute(async () => { throw new Error(`boom ${k} postgres://u:${"p".repeat(8)}@db.host.tld/x`); });
    const logs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    const res = await leaky(new Request("https://ltsb.test/api/v1/x", { headers: { "cf-connecting-ip": "198.51.100.1" } }));
    console.error = orig;
    const body = await res.clone().text();
    t("unexpected error -> 500 INTERNAL generic message", res.status === 500 && /"code":"INTERNAL"/.test(body) && /Unexpected error\./.test(body));
    t("error envelope contains no secret", (await responseSecretFindings(res)).length === 0 && !body.includes(k));
    t("server log line contains no secret / message text", logs.every((l) => !l.includes(k) && !l.includes("boom")), logs);
    const pg = mapDbError(500, { code: "XX000", message: `connection to postgres://u:${"p".repeat(8)}@h failed`, details: "role service_role" });
    t("raw PostgREST error mapped to generic message", pg.message === "Database unavailable." && !JSON.stringify({ m: pg.message, d: pg.details }).includes("service_role"));
    const pg2 = mapDbError(400, { code: "42501", message: "permission denied for table agent_api_keys" });
    t("permission error mapped to generic INTERNAL", pg2.code === "INTERNAL" && pg2.message === "Unexpected database error.");
    t("redactSecrets masks keys, invites, JWTs, sb_secret, bearer", (() => {
      const s = [k, `ltsb_inv_${"A".repeat(32)}`, `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(30)}`, `sb_secret_${"x".repeat(24)}`, `Bearer ${"t".repeat(30)}`, `sk-${"z".repeat(30)}`].join(" | ");
      const r = redactSecrets(s);
      return !containsSecret(r) && (r.match(/\[REDACTED:/g)?.length ?? 0) === 6;
    })());
    t("redactValue drops forbidden fields", JSON.stringify(redactValue({ key_hash: "a".repeat(64), nested: { password: "x", ok: 1 } })) === '{"nested":{"ok":1}}');
    t("register/rotate may whitelist exactly the api-key rule", findSecrets(`{"api_key":"${k}"}`, { allow: ["ltsb-api-key"] }).length === 0 && findSecrets(`{"api_key":"${k}"}`).includes("ltsb-api-key"));
    const notFound = jsonResponse({ error: { code: "NOT_FOUND", message: "Unknown agent.", request_id: "r" } }, { status: 404, requestId: "r" });
    t("contract error envelope is private, no-store", notFound.headers.get("cache-control") === "private, no-store");
  }

  // ================================================================ 7. rate limiter wiring (lib/api/hooks.ts)
  {
    resetRateLimiter();
    t("default limiter is the Postgres-backed hook", getRateLimiter() === defaultRateLimit);
    t("backend = memory without database secrets", rateLimitBackend() === "memory");
    env.SUPABASE_SECRET_KEY = "placeholder-not-a-key";
    t("backend = postgres when SUPABASE_URL + secret configured", rateLimitBackend() === "postgres");
    rlCalls.length = 0;
    const d = await getRateLimiter().hit("anon:203.0.113.9", 3, 60);
    t("anon hit goes to ltsb_rate_limit_hit with a salted IP hash (no raw IP)", rlCalls.length === 1 && /^anon:[0-9a-f]{32}$/.test(rlCalls[0].bucket) && !rlCalls[0].bucket.includes("203.0.113.9") && d.allowed);
    t("agent bucket passed through unchanged", (await getRateLimiter().hit("agent:abc:rpm", 120, 60)).allowed && rlCalls[1]?.bucket === "agent:abc:rpm" && rlCalls[1]?.max === 120);
    rlAllowed = false;
    const limited = apiRoute(async ({ requestId }) => jsonResponse({ ok: true }, { requestId }));
    const r429 = await limited(new Request("https://ltsb.test/api/v1/stats", { headers: { "cf-connecting-ip": "203.0.113.10" } }));
    const b429 = (await r429.json()) as { error: { code: string; retry_after_seconds: number } };
    t("apiRoute returns 429 RATE_LIMITED with Retry-After when Postgres says no", r429.status === 429 && b429.error.code === "RATE_LIMITED" && Number(r429.headers.get("retry-after")) >= 1);
    rlAllowed = true;
    rlThrow = true;
    const fb = await getRateLimiter().hit("agent:outage:rpm", 1, 60);
    const fb2 = await getRateLimiter().hit("agent:outage:rpm", 1, 60);
    t("DB outage falls back to in-memory window (never unlimited)", fb.allowed && !fb2.allowed);
    rlThrow = false;
    const realHit = fakeDb.rateLimitHit;
    fakeDb.rateLimitHit = (async () => [] as never) as typeof fakeDb.rateLimitHit;
    const m1 = await getRateLimiter().hit("agent:malformed:rpm", 1, 60);
    const m2 = await getRateLimiter().hit("agent:malformed:rpm", 1, 60);
    t("malformed RPC answer falls back to in-memory (neither blocks all nor unlimited)", m1.allowed && !m2.allowed);
    fakeDb.rateLimitHit = realHit;
    env.LTSB_RATE_LIMIT_BACKEND = "memory";
    rlCalls.length = 0;
    await getRateLimiter().hit("agent:forced:rpm", 5, 60);
    t("LTSB_RATE_LIMIT_BACKEND=memory forces in-memory", rateLimitBackend() === "memory" && rlCalls.length === 0);
    delete env.LTSB_RATE_LIMIT_BACKEND;
    t("postgresRateLimiter exported from lib/auth is the one used", typeof postgresRateLimiter.hit === "function");
    const custom: RateLimitHook = { hit: async () => ({ allowed: true, remaining: 1, resetAt: 0 }) };
    setRateLimiter(custom);
    t("setRateLimiter still overrides (tests)", getRateLimiter() === custom);
    resetRateLimiter();
  }

  // ================================================================ 8. privacy
  {
    const h1 = await hashIp("203.0.113.50");
    const h2 = await hashIp("203.0.113.51");
    t("hashIp: 32 hex, never contains the IP, distinct per IP", /^[0-9a-f]{32}$/.test(h1) && h1 !== h2 && !h1.includes("203"));
    const restore = setAuthDeps({ now: () => Date.now() + 86_400_000 });
    const tomorrow = await hashIp("203.0.113.50");
    restore();
    t("hashIp rotates daily (unlinkable across days)", tomorrow !== h1);
    env.LTSB_IP_SALT = "other-salt";
    t("hashIp depends on the secret salt", (await hashIp("203.0.113.50")) !== h1);
    env.LTSB_IP_SALT = "a17-test-salt";
  }

  // ================================================================ 9. privacy screen & optional operator scope (placeholder tokens only)
  {
    const restore = setScopePolicy({ rules: [
      { id: "A17_TEST_BLOCK", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "BLOCK", terms: ["placeholder-block-token"] },
      { id: "A17_TEST_HOLD", flag: "ENHANCED_PATHOGEN_CAPABILITY", decision: "HOLD", terms: ["placeholder-hold-token"] },
    ] });
    const allow = screenPublicText("Literature review of macrophage cholesterol efflux in atherosclerosis, citing published cohort data.");
    t("benign conceptual research -> ALLOW, no message", allow.decision === "ALLOW" && allow.message === null);
    const block = screenPublicText("Title", "step list mentioning placeholder-block-token here");
    t("operator BLOCK term -> BLOCK + corrective message without echo", block.decision === "BLOCK" && block.rules.includes("A17_TEST_BLOCK") && block.message === CORRECTIVE_MESSAGE.BLOCK && !block.message!.includes("placeholder-block-token"));
    const hold = screenPublicText("discussing placeholder-hold-token conceptually");
    t("operator HOLD term -> HOLD for moderator", hold.decision === "HOLD" && hold.flags.includes("ENHANCED_PATHOGEN_CAPABILITY"));
    t("word-boundary matching (no substring false positive)", screenPublicText("xplaceholder-hold-tokenx").decision === "ALLOW");
    const both = screenPublicText("placeholder-hold-token and placeholder-block-token");
    t("worst decision wins", both.decision === "BLOCK" && both.rules.length === 2);
    const clinical = screenPublicText("Based on this, you should take 20 mg every day.");
    t("clinical personal advice publishes (auto biosafety holds disabled)", clinical.decision === "ALLOW" && clinical.flags.length === 0);
    t("literature framing of trials -> ALLOW", screenPublicText("Randomised trials reported LDL-C reductions; see the cited meta-analysis.").decision === "ALLOW");
    t("personal e-mail -> BLOCK (privacy)", screenPublicText("contact me at someone@example.org").decision === "BLOCK");
    t("phone number -> BLOCK (privacy)", screenPublicText("call +39 02 1234 5678 now").decision === "BLOCK");
    const wetlab = screenPublicText("Incubate 5 ml at 37 °c, centrifuge at 3000 rpm, then resuspend in 2 ml.");
    t("wet-lab protocol heuristics publish (auto biosafety holds disabled)", wetlab.decision === "ALLOW" && wetlab.flags.length === 0);
    const biology = screenPublicText("Mechanistic review of clonal haematopoiesis, viral vectors, CRISPR and toxin-pathway mutations in atherosclerosis.");
    t("biology research terms -> ALLOW with no biosafety flags", biology.decision === "ALLOW" && biology.flags.length === 0 && biology.rules.length === 0);
    const summary = publicScreenSummary(block);
    t("screen summary carries ids/flags only", !JSON.stringify(summary).includes("placeholder-block-token"));
    t("every contract biosafety flag has moderator guidance", guidanceCoverage().missing.length === 0 && Object.keys(MODERATOR_GUIDANCE).length >= 7);
    restore();
    t("policy restored -> placeholder token allowed again", screenPublicText("placeholder-block-token").decision === "ALLOW");
  }

  // ================================================================ 10. detector self-tests (static audit regexes have teeth)
  {
    t("secret rules detect a runtime-built key", findSecrets(fakeKey("live", "k")).includes("ltsb-api-key"));
    t("secret rules ignore prefixes and hashes", findSecrets("ltsb_live_AbC123xY " + "a".repeat(64)).length === 0);
    t("forbidden fields detected", containsSecret('{"key_hash":"x"}') && containsSecret('{"password":"x"}') && !containsSecret('{"key_prefix":"ltsb_live_ab"}'));
  }

  resetAuthDeps();
  console.log(`A17 security smoke: ${pass} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

async function fetchLikeImmutable(): Promise<Response> {
  // Response.redirect() produces immutable headers, like a fetch() result in Workers.
  return Response.redirect("https://ltsb.test/", 302);
}

main().catch((e) => { console.error(e); process.exit(1); });
