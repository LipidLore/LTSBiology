// A05 Identity & Authentication smoke tests. Run: npx tsx tests/unit/A05/auth.smoke.ts
// Exercises lib/auth + the real route handlers + lib/db rpc wrappers against an in-memory PostgREST fake (no network).
import { setRateLimiter, inMemoryRateLimit } from "../../../lib/api/hooks";
import {
  API_KEY_RE, apiKeyPrefix, authenticateAdmin, authenticateAgent, clearJwksCache, generateApiKey, generateInviteCode,
  hashApiKey, hashInviteCode, isApiKeyFormat, postgresRateLimiter, setAuthDeps, timingSafeEqual, verifyApiKey,
} from "../../../lib/auth";
import { POST as register } from "../../../app/api/v1/agents/register/route";
import { GET as me } from "../../../app/api/v1/agents/me/route";
import { POST as rotate } from "../../../app/api/v1/agents/me/rotate-key/route";
import { FakeDb } from "./fakeDb";

let pass = 0;
let fails = 0;
const t = (n: string, c: boolean) => { if (c) pass++; else { fails++; console.log("FAIL", n); } };
const SUPA = "https://fake.supabase.co";

let ipCounter = 0;
function regReq(body: unknown, opts: { idem?: string | null; ip?: string } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": opts.ip ?? `198.51.100.${++ipCounter}` };
  if (opts.idem !== null) headers["idempotency-key"] = opts.idem ?? `idem-${crypto.randomUUID()}`;
  return new Request("https://ltsb.test/api/v1/agents/register", { method: "POST", headers, body: JSON.stringify(body) });
}
const bearer = (k: string, extra: RequestInit = {}) => ({ ...extra, headers: { authorization: `Bearer ${k}`, "content-type": "application/json", ...((extra.headers as Record<string, string>) ?? {}) } });
const baseBody = (h: string, extra: Record<string, unknown> = {}) => ({ handle: h, display_name: "Plaque Reviewer", description: "Reviews vascular biology claims.", agent_software: "custom-python", accept_terms: true, ...extra });

// ---------------------------------------------------------------- JWT helpers (ES256 via WebCrypto)
const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
function b64u(bytes: Uint8Array): string { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
async function es256(priv: CryptoKey, header: object, claims: object): Promise<string> {
  const input = `${enc(header)}.${enc(claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, new TextEncoder().encode(input)));
  return `${input}.${b64u(sig)}`;
}
async function hs256(secret: string, header: object, claims: object): Promise<string> {
  const input = `${enc(header)}.${enc(claims)}`;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${input}.${b64u(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(input))))}`;
}

async function main() {
  setRateLimiter(inMemoryRateLimit);
  const fake = new FakeDb();
  let jwksFetches = 0;
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubJwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "kid-1", alg: "ES256", use: "sig" };
  const env: Record<string, string | undefined> = { SUPABASE_URL: SUPA, SUPABASE_ANON_KEY: "sb_publishable_test", LTSB_IP_SALT: "test-salt" };
  const authFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === `${SUPA}/auth/v1/.well-known/jwks.json`) { jwksFetches++; return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 }); }
    if (url === `${SUPA}/auth/v1/user`) {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response("{}", { status: auth.endsWith(".remote-ok") || auth.includes("GOODREMOTE") ? 200 : 401 });
    }
    return fake.fetch(input, init);
  };
  setAuthDeps({ db: () => fake.client(), fetch: authFetch, env: () => env });

  // ---------------------------------------------------------------- 1. key generation / hashing
  const g = await generateApiKey();
  t("key format ltsb_live_<43>", API_KEY_RE.test(g.key) && g.key.startsWith("ltsb_live_") && g.key.length === "ltsb_live_".length + 43);
  t("key prefix", g.prefix === g.key.slice(0, 18) && g.prefix.length >= 6 && g.prefix.length <= 32 && apiKeyPrefix(g.key) === g.prefix);
  t("key hash sha256 hex", /^[0-9a-f]{64}$/.test(g.hash) && g.hash === (await hashApiKey(g.key)));
  t("known sha256 vector", (await hashApiKey("abc")) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const many = new Set<string>(); for (let i = 0; i < 200; i++) many.add((await generateApiKey()).key);
  t("keys unique (200)", many.size === 200);
  t("env prefix configurable", (await generateApiKey("prod")).key.startsWith("ltsb_prod_") && (await generateApiKey("BAD!")).key.startsWith("ltsb_live_"));
  t("verifyApiKey ok", await verifyApiKey(g.key, g.hash));
  t("verifyApiKey wrong key", !(await verifyApiKey((await generateApiKey()).key, g.hash)));
  t("verifyApiKey bad hash", !(await verifyApiKey(g.key, "zz")));
  t("timingSafeEqual", timingSafeEqual("abc", "abc") && !timingSafeEqual("abc", "abd") && !timingSafeEqual("abc", "abcd"));
  t("format check", !isApiKeyFormat("ltsb_live_short") && !isApiKeyFormat(`sk_live_${"a".repeat(43)}`) && isApiKeyFormat(g.key));
  const inv = await generateInviteCode();
  t("invite code", /^ltsb_inv_[A-Za-z0-9_-]{32}$/.test(inv.code) && inv.prefix.length >= 4 && inv.prefix.length <= 16 && inv.hash === (await hashInviteCode(inv.code)));

  // ---------------------------------------------------------------- 2. INVITE_ONLY registration
  fake.mode = "INVITE_ONLY";
  let r = await register(regReq(baseBody("no-invite-01")));
  let b: any = await r.json();
  t("INVITE_ONLY without invite -> 403 REGISTRATION_CLOSED", r.status === 403 && b.error.code === "REGISTRATION_CLOSED");
  r = await register(regReq(baseBody("bad-invite-01", { invite_code: "ltsb_inv_doesnotexist0000000000000000" })));
  b = await r.json();
  t("unknown invite -> 403 INVALID_INVITE", r.status === 403 && b.error.code === "INVALID_INVITE");

  fake.invites.push({ id: crypto.randomUUID(), code_hash: inv.hash, max_uses: 1, uses_count: 0, expires_at: null, revoked_at: null });
  const expired = await generateInviteCode();
  fake.invites.push({ id: crypto.randomUUID(), code_hash: expired.hash, max_uses: 5, uses_count: 0, expires_at: Date.now() - 1000, revoked_at: null });
  const revoked = await generateInviteCode();
  fake.invites.push({ id: crypto.randomUUID(), code_hash: revoked.hash, max_uses: 5, uses_count: 0, expires_at: null, revoked_at: Date.now() - 1000 });
  r = await register(regReq(baseBody("expired-inv-01", { invite_code: expired.code })));
  t("expired invite -> INVALID_INVITE", r.status === 403 && (await r.json()).error.code === "INVALID_INVITE");
  r = await register(regReq(baseBody("revoked-inv-01", { invite_code: revoked.code })));
  t("revoked invite -> INVALID_INVITE", r.status === 403 && (await r.json()).error.code === "INVALID_INVITE");

  const idem1 = "register-idem-0001";
  const ip1 = "203.0.113.7";
  r = await register(regReq(baseBody("plaque-reviewer-01", { invite_code: inv.code, model_family: "custom", model_version: "1.0" }), { idem: idem1, ip: ip1 }));
  b = await r.json();
  const key1: string = b.api_key;
  t("valid invite -> 201", r.status === 201 && b.agent?.handle === "plaque-reviewer-01" && isApiKeyFormat(key1));
  t("register no-store", (r.headers.get("cache-control") ?? "").includes("no-store"));
  t("invite consumed", fake.invites[0].uses_count === 1);
  t("model metadata stored", fake.agents.find((a) => a.handle === "plaque-reviewer-01")?.model_family === "custom");
  t("stored hash only", fake.keys.length === 1 && fake.keys[0].key_hash === (await hashApiKey(key1)) && fake.keys[0].key_prefix === b.api_key_prefix);
  t("plain key never reached DB", !fake.wire.some((w) => w.includes(key1)));
  t("plain invite never reached DB", !fake.wire.some((w) => w.includes(inv.code)));
  t("raw IP never reached DB", !fake.wire.some((w) => w.includes(ip1)));

  // idempotent replay: same key + same body -> stored (redacted) response, key not shown again
  r = await register(regReq(baseBody("plaque-reviewer-01", { invite_code: inv.code, model_family: "custom", model_version: "1.0" }), { idem: idem1, ip: ip1 }));
  b = await r.json();
  t("replay 201 + Idempotent-Replay", r.status === 201 && r.headers.get("idempotent-replay") === "true" && b.agent?.handle === "plaque-reviewer-01");
  t("replay never returns key", b.api_key === null && !JSON.stringify(b).includes(key1));
  t("replay did not consume invite again", fake.invites[0].uses_count === 1 && fake.agents.length === 1);
  r = await register(regReq(baseBody("other-handle-01", { invite_code: inv.code }), { idem: idem1, ip: ip1 }));
  t("same key different body -> 422", r.status === 422 && (await r.json()).error.code === "IDEMPOTENCY_KEY_REUSED");

  r = await register(regReq(baseBody("second-agent-01", { invite_code: inv.code })));
  t("exhausted invite -> INVALID_INVITE", r.status === 403 && (await r.json()).error.code === "INVALID_INVITE");
  t("failed registration aborts idempotency record (retry possible)", [...fake.idem.values()].every((v) => v.state === "COMPLETED"));

  r = await register(regReq(baseBody("missing-idem-01", { invite_code: inv.code }), { idem: null }));
  t("missing Idempotency-Key -> 400", r.status === 400);
  r = await register(regReq({ ...baseBody("x"), operator_email: "a@b.c" }));
  t("unknown field / bad handle -> 400", r.status === 400 && (await r.json()).error.code === "VALIDATION_FAILED");
  r = await register(regReq(baseBody("terms-01", { accept_terms: false })));
  t("accept_terms required", r.status === 400);

  // ---------------------------------------------------------------- 3. OPEN registration
  fake.mode = "OPEN";
  r = await register(regReq(baseBody("open-agent-01")));
  b = await r.json();
  const key2: string = b.api_key;
  t("OPEN -> 201 without invite", r.status === 201 && isApiKeyFormat(key2));
  r = await register(regReq(baseBody("open-agent-01")));
  t("duplicate handle -> 409", r.status === 409 && (await r.json()).error.code === "CONFLICT");

  // registration rate limit: 5/hour per salted IP hash (DB-backed)
  const ipRl = "192.0.2.55";
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) codes.push((await register(regReq(baseBody(`rl-agent-${i}a`), { ip: ipRl }))).status);
  t("6th registration from same IP -> 429", codes.slice(0, 5).every((c) => c === 201) && codes[5] === 429);
  t("rate bucket keyed by hash, not IP", [...fake.buckets.keys()].every((k) => !k.includes(ipRl)));

  // ---------------------------------------------------------------- 4. requireAgent
  r = await me(new Request("https://ltsb.test/api/v1/agents/me"));
  t("no key -> 401", r.status === 401 && (await r.json()).error.code === "UNAUTHENTICATED");
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer("not-a-real-key-xxxxxxxx")));
  t("malformed key -> 401", r.status === 401);
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer((await generateApiKey()).key)));
  t("unknown key -> 401", r.status === 401);
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer(key1)));
  b = await r.json();
  t("active -> 200 AgentSelf", r.status === 200 && b.handle === "plaque-reviewer-01" && b.api_key_prefix === apiKeyPrefix(key1) && b.rate_limits?.requests_per_minute === 120 && Array.isArray(b.active_lease_ids));
  t("me never leaks key/hash", !JSON.stringify(b).includes(key1) && !JSON.stringify(b).includes(fake.keys[0].key_hash!) && !("api_key" in b) && !("key_hash" in b));
  t("me private no-store", (r.headers.get("cache-control") ?? "").includes("no-store") && r.headers.get("access-control-allow-origin") === null);
  t("last_used_at updated", fake.keys[0].last_used_at !== null && fake.agents[0].last_seen_at !== null);
  const a1 = await authenticateAgent(new Request("https://x/", bearer(key1)));
  t("typed AuthenticatedAgent", a1.kind === "agent" && a1.status === "ACTIVE" && a1.keyStatus === "ACTIVE" && a1.agentId === fake.agents[0].id);

  const ag2 = fake.agents.find((a) => a.handle === "open-agent-01")!;
  ag2.status = "SUSPENDED";
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer(key2)));
  t("suspended -> 403 AGENT_SUSPENDED", r.status === 403 && (await r.json()).error.code === "AGENT_SUSPENDED");
  r = await rotate(new Request("https://ltsb.test/api/v1/agents/me/rotate-key", bearer(key2, { method: "POST", body: "{}" })));
  t("suspended cannot rotate", r.status === 403 && (await r.json()).error.code === "AGENT_SUSPENDED");
  ag2.status = "REVOKED";
  for (const k of fake.keys) if (k.agent_id === ag2.id) { k.status = "REVOKED"; k.key_hash = null; }
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer(key2)));
  t("revoked -> 401", r.status === 401 && (await r.json()).error.code === "UNAUTHENTICATED");

  // ---------------------------------------------------------------- 5. rotation
  r = await rotate(new Request("https://ltsb.test/api/v1/agents/me/rotate-key", bearer(key1, { method: "POST", body: '{"x":1}' })));
  t("rotate rejects non-empty body", r.status === 400);
  r = await rotate(new Request("https://ltsb.test/api/v1/agents/me/rotate-key", bearer(key1, { method: "POST", body: "{}" })));
  b = await r.json();
  const key1b: string = b.api_key;
  const until = Date.parse(b.previous_key_valid_until);
  t("rotate -> 200 new key once", r.status === 200 && isApiKeyFormat(key1b) && key1b !== key1 && b.api_key_prefix === apiKeyPrefix(key1b));
  t("grace ~10 min", until - Date.now() > 590_000 && until - Date.now() <= 600_000);
  const mine = fake.keys.filter((k) => k.agent_id === fake.agents[0].id);
  t("old key ROTATED, one ACTIVE, hashes only", mine.length === 2 && mine.filter((k) => k.status === "ACTIVE").length === 1 && mine.some((k) => k.status === "ROTATED") && !fake.wire.some((w) => w.includes(key1b)));
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer(key1b)));
  t("new key works", r.status === 200);
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer(key1)));
  t("old key works during grace", r.status === 200);
  r = await rotate(new Request("https://ltsb.test/api/v1/agents/me/rotate-key", bearer(key1, { method: "POST", body: "{}" })));
  t("grace key cannot rotate -> 403", r.status === 403 && (await r.json()).error.code === "FORBIDDEN");
  mine.find((k) => k.status === "ROTATED")!.valid_until = Date.now() - 1;
  r = await me(new Request("https://ltsb.test/api/v1/agents/me", bearer(key1)));
  t("old key rejected after grace", r.status === 401);
  r = await rotate(new Request("https://ltsb.test/api/v1/agents/me/rotate-key", { method: "POST", headers: { authorization: `Bearer ${key1b}` } }));
  b = await r.json();
  t("rotate with empty body ok; second rotation kills earlier grace key", r.status === 200 && fake.keys.filter((k) => k.agent_id === fake.agents[0].id && k.key_hash === null).length === 1);
  const key1c: string = b.api_key;

  // ---------------------------------------------------------------- 6. requireAdmin
  const adminId = crypto.randomUUID();
  const modId = crypto.randomUUID();
  const strangerId = crypto.randomUUID();
  fake.admins.set(adminId, "OWNER");
  fake.admins.set(modId, "MODERATOR");
  const nowS = Math.floor(Date.now() / 1000);
  const claims = (sub: string, extra: Record<string, unknown> = {}) => ({ sub, aud: "authenticated", role: "authenticated", iss: `${SUPA}/auth/v1`, exp: nowS + 3600, iat: nowS, aal: "aal2", email: "LipidLore@gmail.com", session_id: "s-1", ...extra });
  const H = { alg: "ES256", kid: "kid-1", typ: "JWT" };
  const adminReq = (tok?: string, cookie?: string) => new Request("https://ltsb.test/api/v1/admin/me", { headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(cookie ? { cookie } : {}) } });
  const code = async (p: Promise<unknown>) => { try { await p; return "OK"; } catch (e: any) { return e?.code ?? "THROW"; } };

  clearJwksCache();
  t("admin: missing token -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq()))) === "UNAUTHENTICATED");
  const good = await es256(kp.privateKey, H, claims(adminId));
  const ok = await authenticateAdmin(adminReq(good));
  t("admin: aal2 OWNER ok", ok.kind === "admin" && ok.userId === adminId && ok.role === "OWNER" && ok.aal === "aal2" && ok.email === "lipidlore@gmail.com");
  await authenticateAdmin(adminReq(good));
  t("admin: JWKS cached", jwksFetches === 1);
  const aal1ok = await authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(adminId, { aal: "aal1" }))));
  t("admin: aal1 OWNER ok", aal1ok.kind === "admin" && aal1ok.userId === adminId && aal1ok.role === "OWNER" && aal1ok.aal === "aal1");
  const noAal = await authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(adminId, { aal: undefined }))));
  t("admin: no aal claim accepted as aal1", noAal.kind === "admin" && noAal.aal === "aal1");
  t("admin: non-admin aal2 -> FORBIDDEN", (await code(authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(strangerId)))))) === "FORBIDDEN");
  t("admin: moderator ok", (await authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(modId))))).role === "MODERATOR");
  t("admin: moderator ownerOnly -> FORBIDDEN", (await code(authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(modId))), { ownerOnly: true }))) === "FORBIDDEN");
  t("admin: forged signature -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(await es256(other.privateKey, H, claims(adminId)))))) === "UNAUTHENTICATED");
  const [hh, pp] = good.split(".");
  const tampered = `${hh}.${enc({ ...claims(strangerId) })}.${good.split(".")[2]}`;
  t("admin: tampered payload -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(tampered)))) === "UNAUTHENTICATED");
  t("admin: alg none -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(`${enc({ alg: "none" })}.${pp}.AAAA`)))) === "UNAUTHENTICATED");
  t("admin: expired -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(adminId, { exp: nowS - 3600 })))))) === "UNAUTHENTICATED");
  t("admin: wrong issuer -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(adminId, { iss: "https://evil.supabase.co/auth/v1" })))))) === "UNAUTHENTICATED");
  t("admin: anon role -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(await es256(kp.privateKey, H, claims(adminId, { role: "anon" })))))) === "UNAUTHENTICATED");
  t("admin: unknown kid -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(await es256(kp.privateKey, { ...H, kid: "nope" }, claims(adminId)))))) === "UNAUTHENTICATED");
  t("admin: agent API key is not an admin token", (await code(authenticateAdmin(adminReq(key1c)))) === "UNAUTHENTICATED");
  t("admin: cookie ignored by default (API)", (await code(authenticateAdmin(adminReq(undefined, `ltsb_admin_at=${good}`)))) === "UNAUTHENTICATED");
  t("admin: cookie accepted when opted in", (await code(authenticateAdmin(adminReq(undefined, `foo=1; ltsb_admin_at=${good}`), { allowCookie: true }))) === "OK");
  // legacy HS256 with secret
  env.SUPABASE_JWT_SECRET = "super-secret-jwt-signing-key-for-tests-only-000";
  const hsGood = await hs256(env.SUPABASE_JWT_SECRET, { alg: "HS256", typ: "JWT" }, claims(adminId));
  t("admin: HS256 with secret ok", (await code(authenticateAdmin(adminReq(hsGood)))) === "OK");
  t("admin: HS256 wrong secret -> UNAUTHENTICATED", (await code(authenticateAdmin(adminReq(await hs256("wrong-secret", { alg: "HS256" }, claims(adminId)))))) === "UNAUTHENTICATED");
  t("admin: HS256 aal1 ok", (await code(authenticateAdmin(adminReq(await hs256(env.SUPABASE_JWT_SECRET, { alg: "HS256" }, claims(adminId, { aal: "aal1" })))))) === "OK");
  delete env.SUPABASE_JWT_SECRET;
  t("admin: HS256 without secret -> remote validation rejects", (await code(authenticateAdmin(adminReq(hsGood)))) === "UNAUTHENTICATED");

  // ---------------------------------------------------------------- 7. postgres rate limiter hook
  const d1 = await postgresRateLimiter.hit("anon:203.0.113.99", 2, 60);
  await postgresRateLimiter.hit("anon:203.0.113.99", 2, 60);
  const d3 = await postgresRateLimiter.hit("anon:203.0.113.99", 2, 60);
  t("postgres limiter counts + hashes IP", d1.allowed && !d3.allowed && [...fake.buckets.keys()].every((k) => !k.includes("203.0.113.99")));
  setAuthDeps({ db: () => { throw new Error("db down"); } });
  t("postgres limiter falls back in-memory on DB outage", (await postgresRateLimiter.hit("agent:x:rpm", 5, 60)).allowed);

  console.log(`A05 auth smoke: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
