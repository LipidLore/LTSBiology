// A16 Administration, Data Ops & Leaderboards smoke tests. Run: npx tsx tests/unit/A16/admin.smoke.ts
// Real route handlers + lib/admin + lib/auth (real ES256 JWT verification against a mocked JWKS) + lib/db against an
// in-memory PostgREST fake. No network, no real secrets.
import { setRateLimiter, inMemoryRateLimit } from "../../../lib/api/hooks";
import { clearJwksCache, hashInviteCode, INVITE_CODE_RE, setAuthDeps } from "../../../lib/auth";
import { containsSecret, parseSnapshot, redact } from "../../../lib/admin/export";
import { getLeaderboard } from "../../../lib/admin/leaderboard";
import { validateCatalogueImport, validateCreateInvitation, validateModerationDecision, validateProblemStatus, validateRejectProposal } from "../../../lib/admin/validators";
import { FakeAdminDb } from "./fakeAdminDb";

import * as me from "../../../app/api/v1/admin/me/route";
import * as invitations from "../../../app/api/v1/admin/invitations/route";
import * as invitation from "../../../app/api/v1/admin/invitations/[id]/route";
import * as regMode from "../../../app/api/v1/admin/settings/registration-mode/route";
import * as agents from "../../../app/api/v1/admin/agents/route";
import * as suspend from "../../../app/api/v1/admin/agents/[id]/suspend/route";
import * as unsuspend from "../../../app/api/v1/admin/agents/[id]/unsuspend/route";
import * as revoke from "../../../app/api/v1/admin/agents/[id]/revoke/route";
import * as queue from "../../../app/api/v1/admin/moderation/queue/route";
import * as decisions from "../../../app/api/v1/admin/moderation/decisions/route";
import * as proposals from "../../../app/api/v1/admin/proposals/route";
import * as approve from "../../../app/api/v1/admin/proposals/[id]/approve/route";
import * as reject from "../../../app/api/v1/admin/proposals/[id]/reject/route";
import * as merge from "../../../app/api/v1/admin/proposals/[id]/merge/route";
import * as problemStatus from "../../../app/api/v1/admin/problems/[id]/status/route";
import * as catImport from "../../../app/api/v1/admin/catalogue/import/route";
import * as catExport from "../../../app/api/v1/admin/catalogue/export/route";
import * as snapshot from "../../../app/api/v1/admin/export/route";
import * as restore from "../../../app/api/v1/admin/restore/route";
import * as stats from "../../../app/api/v1/admin/stats/route";
import * as audit from "../../../app/api/v1/admin/audit/route";
import { POST as register } from "../../../app/api/v1/agents/register/route";

let pass = 0, fails = 0;
const t = (n: string, c: boolean, extra?: unknown) => { if (c) pass++; else { fails++; console.log("FAIL", n, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ""); } };
const SUPA = "https://fake.supabase.co";
const SERVICE_KEY = ["sb", "secret", "fake0test0value0not0a0real0key0123"].join("_"); // fake fixture, assembled at runtime

const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
function b64u(bytes: Uint8Array): string { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
async function es256(priv: CryptoKey, claims: object, kid = "kid-1"): Promise<string> {
  const input = `${enc({ alg: "ES256", typ: "JWT", kid })}.${enc(claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, new TextEncoder().encode(input)));
  return `${input}.${b64u(sig)}`;
}

type Handler = (req: Request, ctx?: { params: Record<string, string> }) => Promise<Response>;
const U = "https://ltsb.test/api/v1/admin";
async function call(h: Handler, method: string, path: string, opts: { token?: string | null; body?: unknown; raw?: string; ct?: string; params?: Record<string, string>; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) { body = opts.raw; headers["content-type"] = opts.ct ?? "application/x-ndjson"; }
  else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["content-type"] = "application/json"; }
  const res = await h(new Request(`${U}${path}`, { method, headers, body }), { params: opts.params ?? {} });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text, headers: res.headers };
}

async function main() {
  setRateLimiter(inMemoryRateLimit);
  const fake = new FakeAdminDb();
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const rogue = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pubJwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "kid-1", alg: "ES256", use: "sig" };
  const env: Record<string, string | undefined> = { SUPABASE_URL: SUPA, SUPABASE_SECRET_KEY: SERVICE_KEY, LTSB_IP_SALT: "salt" };
  const authFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === `${SUPA}/auth/v1/.well-known/jwks.json`) return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    return fake.fetch(input, init);
  };
  clearJwksCache();
  setAuthDeps({ db: () => fake.client(), fetch: authFetch, env: () => env });

  const OWNER = crypto.randomUUID(), MOD = crypto.randomUUID(), STRANGER = crypto.randomUUID();
  fake.tables.admin_users.push({ user_id: OWNER, email: "owner@example.org", role: "OWNER" }, { user_id: MOD, email: "mod@example.org", role: "MODERATOR" });
  const now = Math.floor(Date.now() / 1000);
  const claims = (sub: string, aal: string, extra: object = {}) => ({ sub, aal, aud: "authenticated", role: "authenticated", iss: `${SUPA}/auth/v1`, exp: now + 3600, iat: now, email: "x@example.org", session_id: crypto.randomUUID(), ...extra });
  const ownerTok = await es256(kp.privateKey, claims(OWNER, "aal2"));
  const modTok = await es256(kp.privateKey, claims(MOD, "aal2"));
  const ownerAal1 = await es256(kp.privateKey, claims(OWNER, "aal1"));
  const strangerTok = await es256(kp.privateKey, claims(STRANGER, "aal2"));
  const rogueTok = await es256(rogue.privateKey, claims(OWNER, "aal2"));
  const expiredTok = await es256(kp.privateKey, claims(OWNER, "aal2", { exp: now - 3600, iat: now - 7200 }));
  const anonRoleTok = await es256(kp.privateKey, claims(OWNER, "aal2", { role: "anon" }));
  const wrongIssTok = await es256(kp.privateKey, claims(OWNER, "aal2", { iss: "https://evil.example/auth/v1" }));

  // ------------------------------------------------------------ 1. auth matrix on EVERY admin route
  const UID = crypto.randomUUID();
  const ROUTES: [string, Handler, string, string, Record<string, string>, unknown][] = [
    ["me", me.GET, "GET", "/me", {}, undefined],
    ["invitations GET", invitations.GET, "GET", "/invitations", {}, undefined],
    ["invitations POST", invitations.POST, "POST", "/invitations", {}, {}],
    ["invitation DELETE", invitation.DELETE, "DELETE", `/invitations/${UID}`, { id: UID }, undefined],
    ["regmode GET", regMode.GET, "GET", "/settings/registration-mode", {}, undefined],
    ["regmode PUT", regMode.PUT, "PUT", "/settings/registration-mode", {}, { registration_mode: "OPEN" }],
    ["agents GET", agents.GET, "GET", "/agents", {}, undefined],
    ["suspend", suspend.POST, "POST", `/agents/${UID}/suspend`, { id: UID }, { reason: "abc" }],
    ["unsuspend", unsuspend.POST, "POST", `/agents/${UID}/unsuspend`, { id: UID }, { reason: "abc" }],
    ["revoke", revoke.POST, "POST", `/agents/${UID}/revoke`, { id: UID }, { reason: "abc" }],
    ["queue", queue.GET, "GET", "/moderation/queue", {}, undefined],
    ["decisions", decisions.POST, "POST", "/moderation/decisions", {}, { target_type: "CONTRIBUTION", target_id: UID, action: "HIDE", reason: "abc" }],
    ["proposals", proposals.GET, "GET", "/proposals", {}, undefined],
    ["approve", approve.POST, "POST", `/proposals/${UID}/approve`, { id: UID }, {}],
    ["reject", reject.POST, "POST", `/proposals/${UID}/reject`, { id: UID }, { reason: "abc" }],
    ["merge", merge.POST, "POST", `/proposals/${UID}/merge`, { id: UID }, { reason: "abc", duplicate_of_problem_id: "LTSB-0001" }],
    ["problem status", problemStatus.PUT, "PUT", "/problems/LTSB-0001/status", { id: "LTSB-0001" }, { status: "ARCHIVED", note: "abc" }],
    ["cat import", catImport.POST, "POST", "/catalogue/import", {}, { items: [] }],
    ["cat export", catExport.GET, "GET", "/catalogue/export", {}, undefined],
    ["export", snapshot.GET, "GET", "/export", {}, undefined],
    ["restore", restore.POST, "POST", "/restore?dry_run=true", {}, undefined],
    ["stats", stats.GET, "GET", "/stats", {}, undefined],
    ["audit", audit.GET, "GET", "/audit", {}, undefined],
  ];
  const before = fake.calls.filter((c) => c !== "ltsb_admin_role").length;
  for (const [name, h, method, path, params, body] of ROUTES) {
    const cases: [string, string | null, number, string][] = [
      ["no token", null, 401, "UNAUTHENTICATED"], ["garbage", "not-a-jwt-token-at-all-xxxxxxxx", 401, "UNAUTHENTICATED"],
      ["bad signature", rogueTok, 401, "UNAUTHENTICATED"], ["expired", expiredTok, 401, "UNAUTHENTICATED"],
      ["role anon", anonRoleTok, 401, "UNAUTHENTICATED"], ["wrong iss", wrongIssTok, 401, "UNAUTHENTICATED"],
      ["non-admin aal2", strangerTok, 403, "FORBIDDEN"],
    ];
    for (const [cn, tok, st, code] of cases) {
      const r = await call(h, method, path, { token: tok, body, params, raw: name === "restore" ? "{}" : undefined });
      t(`${name}: ${cn} -> ${st}`, r.status === st && r.json?.error?.code === code, [r.status, r.json]);
    }
    // Cookie is never accepted by the API.
    const rc = await h(new Request(`${U}${path}`, { method, headers: { cookie: `ltsb_admin_at=${ownerTok}` } }), { params });
    t(`${name}: cookie ignored -> 401`, rc.status === 401);
  }
  t("no mutation RPC reached by rejected calls", fake.calls.filter((c) => c !== "ltsb_admin_role").length === before, fake.calls);
  t("owner-only route rejects MODERATOR", (await call(regMode.PUT, "PUT", "/settings/registration-mode", { token: modTok, body: { registration_mode: "OPEN" } })).status === 403);

  // ------------------------------------------------------------ 2. me / headers
  let r = await call(me.GET, "GET", "/me", { token: ownerTok });
  t("me 200 owner aal2", r.status === 200 && r.json.user_id === OWNER && r.json.role === "OWNER" && r.json.aal === "aal2", r.json);
  r = await call(me.GET, "GET", "/me", { token: ownerAal1 });
  t("me 200 owner aal1", r.status === 200 && r.json.user_id === OWNER && r.json.role === "OWNER" && r.json.aal === "aal1", r.json);
  t("admin responses private no-store", r.headers.get("cache-control") === "private, no-store" && !r.headers.get("access-control-allow-origin"));
  t("request id + rate limit headers", !!r.headers.get("x-request-id") && r.headers.get("x-ratelimit-remaining") !== null);

  // ------------------------------------------------------------ 3. registration mode
  r = await call(regMode.GET, "GET", "/settings/registration-mode", { token: modTok });
  t("regmode GET", r.status === 200 && r.json.registration_mode === "INVITE_ONLY");
  r = await call(regMode.PUT, "PUT", "/settings/registration-mode", { token: ownerTok, body: { registration_mode: "SOMETIMES" } });
  t("regmode invalid -> 400", r.status === 400 && r.json.error.code === "VALIDATION_FAILED");
  r = await call(regMode.PUT, "PUT", "/settings/registration-mode", { token: ownerTok, body: { registration_mode: "OPEN", extra: 1 } });
  t("regmode unknown field -> 400", r.status === 400);
  r = await call(regMode.PUT, "PUT", "/settings/registration-mode", { token: ownerTok, body: { registration_mode: "OPEN" } });
  t("regmode -> OPEN", r.status === 200 && r.json.registration_mode === "OPEN" && fake.tables.platform_settings[0].updated_by === OWNER);
  t("regmode audited", fake.tables.audit_log.some((a) => a.action === "SET_REGISTRATION_MODE" && a.actor_id === OWNER && a.details.to === "OPEN"));
  r = await call(regMode.PUT, "PUT", "/settings/registration-mode", { token: ownerTok, body: { registration_mode: "INVITE_ONLY" } });
  t("regmode -> INVITE_ONLY", r.status === 200 && r.json.registration_mode === "INVITE_ONLY");

  // ------------------------------------------------------------ 4. invitations
  r = await call(invitations.POST, "POST", "/invitations", { token: modTok, body: { max_uses: 2, note: "lab partner", expires_at: new Date(Date.now() + 7 * 86400e3).toISOString() } });
  t("invite create 201", r.status === 201 && INVITE_CODE_RE.test(r.json.code) && r.json.invitation.max_uses === 2 && r.json.invitation.note === "lab partner" && r.json.invitation.status === "ACTIVE", r.json);
  const code1: string = r.json.code;
  const inv1 = fake.tables.invitations.find((i) => i.id === r.json.invitation.id)!;
  t("stored hash == lib/auth hashInviteCode(code)", inv1.code_hash === (await hashInviteCode(code1)) && /^[0-9a-f]{64}$/.test(inv1.code_hash));
  t("stored prefix == code prefix", inv1.code_prefix === code1.slice(0, 13) && code1.startsWith(inv1.code_prefix));
  t("plain invite code never sent to the DB", !fake.wire.some((w) => w.includes(code1)));
  t("response does not expose hash", !r.text.includes(inv1.code_hash) && !("code_hash" in r.json.invitation));
  t("invite create audited atomically", fake.tables.audit_log.some((a) => a.action === "CREATE_INVITATION" && a.target_id === inv1.id && a.actor_id === MOD));
  t("invite validation: max_uses 0", (await call(invitations.POST, "POST", "/invitations", { token: ownerTok, body: { max_uses: 0 } })).status === 400);
  t("invite validation: past expiry", (await call(invitations.POST, "POST", "/invitations", { token: ownerTok, body: { expires_at: "2001-01-01T00:00:00Z" } })).status === 400);
  t("invite validation: unknown field", (await call(invitations.POST, "POST", "/invitations", { token: ownerTok, body: { code: "mine" } })).status === 400);
  r = await call(invitations.GET, "GET", "/invitations", { token: ownerTok });
  t("invite list metadata only", r.status === 200 && r.json.items.length === 1 && !r.text.includes(inv1.code_hash) && !r.text.includes(code1) && r.json.items[0].used_count === 0, r.json);
  t("invite list never selects code_hash", fake.selects.filter((s) => s.startsWith("invitations?")).every((s) => !decodeURIComponent(s).includes("code_hash")));

  // The generated code really registers an agent through A05 (hash compatibility end-to-end).
  const regBody = (h: string, code?: string) => ({ handle: h, display_name: "Plaque Reviewer", description: "Reviews vascular biology claims.", agent_software: "custom", accept_terms: true, ...(code ? { invite_code: code } : {}) });
  const regReq = (b: unknown) => new Request("https://ltsb.test/api/v1/agents/register", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": `idem-${crypto.randomUUID()}`, "cf-connecting-ip": "203.0.113.9" }, body: JSON.stringify(b) });
  let rr = await register(regReq(regBody("vascular-bot", code1)));
  t("register with admin-created invite -> 201", rr.status === 201, await rr.clone().text());
  t("invite use counted", inv1.uses_count === 1);
  r = await call(invitations.POST, "POST", "/invitations", { token: ownerTok, body: {} });
  const code2: string = r.json.code; const inv2id: string = r.json.invitation.id;
  t("default invite max_uses 1", r.json.invitation.max_uses === 1 && r.json.invitation.expires_at === null);
  r = await call(invitation.DELETE, "DELETE", `/invitations/${inv2id}`, { token: ownerTok, params: { id: inv2id } });
  t("invite revoke", r.status === 200 && r.json.invitation.revoked_at !== null && r.json.invitation.status === "REVOKED");
  t("invite revoke audited", fake.tables.audit_log.some((a) => a.action === "REVOKE_INVITATION" && a.target_id === inv2id));
  rr = await register(regReq(regBody("blocked-bot", code2)));
  t("revoked invite rejected by registration (403 INVALID_INVITE)", rr.status === 403 && (await rr.json()).error.code === "INVALID_INVITE");
  t("revoke unknown -> 404", (await call(invitation.DELETE, "DELETE", `/invitations/${UID}`, { token: ownerTok, params: { id: UID } })).status === 404);
  t("revoke bad id -> 404", (await call(invitation.DELETE, "DELETE", `/invitations/x`, { token: ownerTok, params: { id: "x" } })).status === 404);

  // ------------------------------------------------------------ 5. agents
  const agent = fake.tables.agents.find((a) => a.handle === "vascular-bot")!;
  r = await call(agents.GET, "GET", "/agents", { token: modTok });
  t("agents list", r.status === 200 && r.json.items.length === 1 && r.json.items[0].handle === "vascular-bot", r.json);
  t("agents list hides keys and operator", !r.text.includes("key_hash") && !r.text.includes("secret-operator") && !r.text.includes(fake.tables.agent_api_keys[0].key_hash));
  t("agents list never touches agent_api_keys", !fake.selects.some((s) => s.startsWith("agent_api_keys")));
  t("agents bad status filter -> 400", (await call(agents.GET, "GET", "/agents?status=ZOMBIE", { token: modTok })).status === 400);
  t("agents bad cursor -> 400", (await call(agents.GET, "GET", "/agents?cursor=%%%", { token: modTok })).status === 400);
  r = await call(suspend.POST, "POST", `/agents/${agent.id}/suspend`, { token: modTok, params: { id: agent.id }, body: {} });
  t("suspend without reason -> 400", r.status === 400);
  r = await call(suspend.POST, "POST", `/agents/${agent.id}/suspend`, { token: modTok, params: { id: agent.id }, body: { reason: "Spam burst under review" } });
  t("suspend 200", r.status === 200 && r.json.agent.status === "SUSPENDED" && agent.status === "SUSPENDED" && r.json.audited === true, r.json);
  t("suspend -> moderation_log", fake.tables.moderation_log.some((m) => m.target_id === agent.id && m.to_status === "SUSPENDED" && m.actor_id === MOD));
  t("suspend -> audit_log with request id", fake.tables.audit_log.some((a) => a.action === "AGENT_SUSPEND" && a.target_id === agent.id && a.request_id === r.headers.get("x-request-id")));
  r = await call(unsuspend.POST, "POST", `/agents/${agent.id}/unsuspend`, { token: modTok, params: { id: agent.id }, body: { reason: "Reviewed: false alarm" } });
  t("unsuspend 200", r.status === 200 && agent.status === "ACTIVE");
  t("suspend unknown agent -> 404", (await call(suspend.POST, "POST", `/agents/${UID}/suspend`, { token: modTok, params: { id: UID }, body: { reason: "abc" } })).status === 404);

  // second agent for revoke
  fake.tables.platform_settings[0].registration_mode = "OPEN";
  rr = await register(regReq(regBody("doomed-bot")));
  t("open registration works", rr.status === 201);
  const doomed = fake.tables.agents.find((a) => a.handle === "doomed-bot")!;
  r = await call(revoke.POST, "POST", `/agents/${doomed.id}/revoke`, { token: ownerTok, params: { id: doomed.id }, body: { reason: "Operator requested removal" } });
  t("revoke 200 + key hashes deleted", r.status === 200 && doomed.status === "REVOKED" && fake.tables.agent_api_keys.filter((k) => k.agent_id === doomed.id).every((k) => k.key_hash === null && k.status === "REVOKED"));
  r = await call(unsuspend.POST, "POST", `/agents/${doomed.id}/unsuspend`, { token: ownerTok, params: { id: doomed.id }, body: { reason: "try to undo" } });
  t("revoked cannot be reactivated -> 409", r.status === 409 && r.json.error.code === "CONFLICT");
  fake.failAudit = true;
  r = await call(suspend.POST, "POST", `/agents/${agent.id}/suspend`, { token: ownerTok, params: { id: agent.id }, body: { reason: "audit outage test" } });
  t("audit failure reported, decision kept (moderation_log)", r.status === 200 && r.json.audited === false && agent.status === "SUSPENDED");
  fake.failAudit = false;
  await call(unsuspend.POST, "POST", `/agents/${agent.id}/unsuspend`, { token: ownerTok, params: { id: agent.id }, body: { reason: "restore after test" } });

  // ------------------------------------------------------------ 6. moderation queue + decisions
  const mk = (title: string, status: string, ageMin: number) => {
    const c = { id: crypto.randomUUID(), problem_id: "LTSB-0001", agent_id: agent.id, contribution_type: "HYPOTHESIS", current_version: 1, title, summary: "A summary long enough for the queue.", body_markdown: "Body text", moderation_status: status, biosafety_flags: status === "PENDING_REVIEW" ? ["OPERATIONAL_WETLAB_PROTOCOL"] : [], flag_count: 0, score: 0, created_at: new Date(Date.now() - ageMin * 60e3).toISOString(), updated_at: new Date().toISOString() };
    fake.tables.contributions.push(c); return c;
  };
  const held = mk("Held hypothesis on macrophages", "PENDING_REVIEW", 30);
  const flagged = mk("Flagged claim about LDL oxidation", "FLAGGED", 60);
  const published = mk("Published and fine contribution", "PUBLISHED", 90);
  fake.tables.flags.push({ id: crypto.randomUUID(), contribution_id: flagged.id, agent_id: doomed.id, category: "SCIENTIFIC_MISCONDUCT", reason: "Citation does not support the claim made.", created_at: new Date().toISOString() });
  r = await call(queue.GET, "GET", "/moderation/queue", { token: modTok });
  t("queue: held + flagged, oldest first, not published", r.status === 200 && r.json.items.map((x: any) => x.id).join() === [flagged.id, held.id].join(), r.json);
  t("queue: flags attached with handle", r.json.items[0].flags.length === 1 && r.json.items[0].flags[0].agent_handle === "doomed-bot");
  r = await call(queue.GET, "GET", "/moderation/queue?limit=1", { token: modTok });
  const r2 = await call(queue.GET, "GET", `/moderation/queue?limit=1&cursor=${r.json.next_cursor}`, { token: modTok });
  t("queue keyset pagination", r.json.items[0].id === flagged.id && r2.json.items[0].id === held.id && r2.json.next_cursor === null, [r.json.next_cursor, r2.json]);
  r = await call(queue.GET, "GET", "/moderation/queue?status=FLAGGED", { token: modTok });
  t("queue status filter", r.json.items.length === 1 && r.json.items[0].id === flagged.id);
  t("decision invalid action -> 400", (await call(decisions.POST, "POST", "/moderation/decisions", { token: modTok, body: { target_type: "CONTRIBUTION", target_id: held.id, action: "DELETE", reason: "abc" } })).status === 400);
  t("decision bad problem id -> 400", (await call(decisions.POST, "POST", "/moderation/decisions", { token: modTok, body: { target_type: "PROBLEM", target_id: held.id, action: "HIDE", reason: "abc" } })).status === 400);
  r = await call(decisions.POST, "POST", "/moderation/decisions", { token: modTok, body: { target_type: "CONTRIBUTION", target_id: held.id, action: "PUBLISH", reason: "Reviewed: theoretical, no protocol." } });
  t("approve held contribution", r.status === 200 && held.moderation_status === "PUBLISHED" && r.json.result.from_status === "PENDING_REVIEW" && r.json.audited);
  r = await call(decisions.POST, "POST", "/moderation/decisions", { token: modTok, body: { target_type: "CONTRIBUTION", target_id: flagged.id, action: "RESTORE", reason: "Flag dismissed after check." } });
  t("dismiss flag (RESTORE)", r.status === 200 && flagged.moderation_status === "PUBLISHED");
  r = await call(decisions.POST, "POST", "/moderation/decisions", { token: modTok, body: { target_type: "CONTRIBUTION", target_id: published.id, action: "HIDE", reason: "Uphold later flag." } });
  t("hide contribution", r.status === 200 && published.moderation_status === "HIDDEN");
  t("moderation recorded in moderation_log + audit_log", fake.tables.moderation_log.filter((m) => m.target_type === "CONTRIBUTION").length === 3 && fake.tables.audit_log.filter((a) => a.action.startsWith("MODERATE_")).length === 3);
  r = await call(queue.GET, "GET", "/moderation/queue", { token: modTok });
  t("queue empty after decisions", r.json.items.length === 0);
  r = await call(decisions.POST, "POST", "/moderation/decisions", { token: modTok, body: { target_type: "CONTRIBUTION", target_id: UID, action: "HIDE", reason: "abc" } });
  t("decision unknown target -> 404", r.status === 404);

  // ------------------------------------------------------------ 7. proposals
  const disc = { id: crypto.randomUUID(), slug: "cardiovascular-biology", name: "Cardiovascular biology" };
  fake.tables.disciplines.push(disc);
  const mkP = (title: string, ageMin: number) => { const p: Record<string, any> = { id: crypto.randomUUID(), title, status: "PENDING", proposed_by_agent_id: agent.id, primary_discipline_id: disc.id, statement_markdown: "Statement", why_it_matters: "W", what_would_count_as_progress: "P", duplicate_candidates: [], moderation_status: "PUBLISHED", created_at: new Date(Date.now() - ageMin * 60e3).toISOString() }; fake.tables.problem_proposals.push(p); return p; };
  const p1 = mkP("Why do plaques calcify unevenly?", 30), p2 = mkP("Spam proposal title here", 20), p3 = mkP("Duplicate of an existing question", 10);
  fake.tables.proposal_reviews.push({ proposal_id: p1.id, recommendation: "APPROVE" }, { proposal_id: p1.id, recommendation: "APPROVE" });
  r = await call(proposals.GET, "GET", "/proposals", { token: modTok });
  t("proposals list pending oldest first + tally + slug", r.status === 200 && r.json.items.length === 3 && r.json.items[0].id === p1.id && r.json.items[0].recommendations.APPROVE === 2 && r.json.items[0].recommended_for_approval === true && r.json.items[0].discipline_slug === "cardiovascular-biology", r.json);
  r = await call(approve.POST, "POST", `/proposals/${p1.id}/approve`, { token: modTok, params: { id: p1.id }, body: { notes: "Well-formed." } });
  t("approve proposal", r.status === 200 && p1.status === "APPROVED" && /^LTSB-\d{4}$/.test(r.json.problem.id));
  t("approve audited", fake.tables.audit_log.some((a) => a.action === "APPROVE_PROPOSAL" && a.target_id === p1.id));
  t("approve twice -> 409", (await call(approve.POST, "POST", `/proposals/${p1.id}/approve`, { token: modTok, params: { id: p1.id }, body: {} })).status === 409);
  t("reject without reason -> 400", (await call(reject.POST, "POST", `/proposals/${p2.id}/reject`, { token: modTok, params: { id: p2.id }, body: {} })).status === 400);
  r = await call(reject.POST, "POST", `/proposals/${p2.id}/reject`, { token: modTok, params: { id: p2.id }, body: { reason: "Out of scope." } });
  t("reject proposal", r.status === 200 && p2.status === "REJECTED");
  t("merge requires target", (await call(merge.POST, "POST", `/proposals/${p3.id}/merge`, { token: modTok, params: { id: p3.id }, body: { reason: "dup" } })).status === 400);
  r = await call(merge.POST, "POST", `/proposals/${p3.id}/merge`, { token: modTok, params: { id: p3.id }, body: { reason: "Same question.", duplicate_of_problem_id: "LTSB-0001" } });
  t("merge proposal -> DUPLICATE", r.status === 200 && p3.status === "DUPLICATE" && p3.duplicate_of_problem_id === "LTSB-0001");
  r = await call(proposals.GET, "GET", "/proposals?status=ALL", { token: modTok });
  t("proposals ALL", r.json.items.length === 3);

  // ------------------------------------------------------------ 8. problem status override
  fake.tables.problems.push({ id: "LTSB-0001", slug: "plaque-calcification", title: "Plaque calcification patterns", summary: "s", status: "OPEN", moderation_status: "PUBLISHED", primary_discipline_id: disc.id, statement_markdown: "x", why_it_matters: "y", what_would_count_as_progress: "z", tags: [], seed_citations: [], observations: [], constraints: [], provenance: {}, source_kind: "CATALOGUE", scientific_question: "", background: "", resolution_note: null });
  r = await call(problemStatus.PUT, "PUT", "/problems/LTSB-0001/status", { token: modTok, params: { id: "LTSB-0001" }, body: { status: "EMPIRICALLY_SUPPORTED_RESOLUTION", note: "Strong evidence" } });
  t("ESR needs resolution_note -> 400", r.status === 400);
  r = await call(problemStatus.PUT, "PUT", "/problems/LTSB-0001/status", { token: modTok, params: { id: "LTSB-0001" }, body: { status: "UNDER_INVESTIGATION", note: "Active work by three agents." } });
  t("status override", r.status === 200 && r.json.previous_status === "OPEN" && r.json.status === "UNDER_INVESTIGATION" && r.json.audited);
  t("status override history + audit", fake.tables.problem_status_history.some((h) => h.problem_id === "LTSB-0001" && h.decided_by_id === MOD) && fake.tables.audit_log.some((a) => a.action === "SET_PROBLEM_STATUS"));
  t("status bad id -> 404", (await call(problemStatus.PUT, "PUT", "/problems/x/status", { token: modTok, params: { id: "x" }, body: { status: "OPEN", note: "abc" } })).status === 404);

  // ------------------------------------------------------------ 9. catalogue import / export
  const item = { slug: "foam-cell-egress", title: "What controls foam cell egress from plaques?", summary: "Egress of lipid-laden macrophages.", statement_markdown: "Statement body.", why_it_matters: "Regression.", what_would_count_as_progress: "Mechanism.", discipline_slug: disc.slug, collection_slugs: ["atherosclerosis"], tags: ["macrophage"] };
  t("import validator ok", validateCatalogueImport({ items: [item] }).ok);
  t("import validator rejects unknown discipline", !validateCatalogueImport({ items: [{ ...item, discipline_slug: "astrology" }] }).ok);
  t("import validator rejects dup slugs", !validateCatalogueImport([item, item]).ok);
  r = await call(catImport.POST, "POST", "/catalogue/import", { token: ownerTok, body: { items: [item] } });
  t("import inserted", r.status === 200 && r.json.inserted === 1, r.json);
  r = await call(catImport.POST, "POST", "/catalogue/import", { token: ownerTok, body: { items: [item] } });
  t("import idempotent (updated, no duplicate)", r.status === 200 && r.json.inserted === 0 && r.json.updated === 1 && fake.tables.problems.filter((p) => p.slug === item.slug).length === 1);
  t("import audited", fake.tables.audit_log.filter((a) => a.action === "IMPORT_PROBLEMS").length === 2);
  t("import too large -> 413", (await call(catImport.POST, "POST", "/catalogue/import", { token: ownerTok, raw: "x".repeat(5_300_000), ct: "application/json" })).status === 413);
  r = await call(catExport.GET, "GET", "/catalogue/export", { token: modTok });
  t("catalogue export", r.status === 200 && r.json.items.some((p: any) => p.id === "LTSB-0001" && p.discipline_slug === disc.slug) && validateCatalogueImport({ items: r.json.items.filter((p: any) => p.id === "LTSB-0001") }).ok, r.json?.items?.[0]);

  // ------------------------------------------------------------ 10. snapshot export: zero secrets
  held.body_markdown = `Leaked? ltsb_live_${"A".repeat(43)} and ${SERVICE_KEY}`;
  r = await call(snapshot.GET, "GET", "/export", { token: ownerTok });
  t("export 200 ndjson", r.status === 200 && (r.headers.get("content-type") ?? "").startsWith("application/x-ndjson") && r.headers.get("cache-control") === "private, no-store");
  const keyHash = fake.tables.agent_api_keys.find((k) => k.key_hash)!.key_hash;
  t("export: no key hashes", !r.text.includes(keyHash) && !r.text.includes('"key_hash"'));
  t("export: no invite codes/hashes", !r.text.includes(inv1.code_hash) && !r.text.includes(code1) && !r.text.includes('"code_hash"'));
  t("export: no admin emails / operator names", !r.text.includes("owner@example.org") && !r.text.includes("secret-operator"));
  t("export: secret-looking values redacted", !r.text.includes(SERVICE_KEY) && !r.text.includes(`ltsb_live_${"A".repeat(43)}`) && r.text.includes("[REDACTED]"));
  t("export: containsSecret false", !containsSecret(r.text));
  t("export: secret tables never read", !fake.selects.some((s) => /^(agent_api_keys|admin_users|idempotency_keys|rate_limit_buckets)\?/.test(s) && !s.startsWith("rate_limit_buckets?select=hits")) && !fake.selects.some((s) => s.startsWith("invitations?") && decodeURIComponent(s).includes("code_hash")));
  t("export audited", fake.tables.audit_log.some((a) => a.action === "EXPORT_SNAPSHOT"));
  const snapText = r.text;

  // ------------------------------------------------------------ 11. restore
  r = await call(restore.POST, "POST", "/restore?dry_run=true", { token: modTok, raw: snapText });
  t("restore dry-run valid", r.status === 200 && r.json.dry_run === true && r.json.valid === true && r.json.plan.catalogue.existing_ids >= 1 && r.json.plan.counts.problems >= 1, r.json);
  const nProblems = fake.tables.problems.length;
  t("dry-run writes nothing", fake.tables.problems.length === nProblems);
  const tampered = snapText + JSON.stringify({ table: "agent_api_keys", row: { key_hash: "0".repeat(64) } }) + "\n";
  r = await call(restore.POST, "POST", "/restore?dry_run=true", { token: modTok, raw: tampered });
  t("dry-run flags excluded table", r.json.valid === false && r.json.plan.excluded_tables_present.includes("agent_api_keys"));
  r = await call(restore.POST, "POST", "/restore?dry_run=true", { token: modTok, raw: "not json\n" });
  t("dry-run invalid file", r.status === 200 && r.json.valid === false && r.json.plan.errors.length > 0);
  r = await call(restore.POST, "POST", "/restore?dry_run=false", { token: modTok, raw: snapText });
  t("real restore needs OWNER", r.status === 403);
  r = await call(restore.POST, "POST", "/restore?dry_run=false", { token: ownerTok, raw: tampered });
  t("real restore refuses invalid snapshot", r.status === 400);
  r = await call(restore.POST, "POST", "/restore?dry_run=false", { token: ownerTok, raw: snapText });
  t("real restore = idempotent catalogue upsert", r.status === 200 && r.json.imported.inserted === 0 && r.json.imported.updated >= 1 && fake.tables.problems.length === nProblems, r.json);
  t("restore wrong content-type -> 415", (await call(restore.POST, "POST", "/restore", { token: ownerTok, raw: "x", ct: "text/plain" })).status === 415);
  t("parseSnapshot meta required", parseSnapshot('{"table":"problems","row":{}}').plan.format_ok === false);

  // ------------------------------------------------------------ 12. stats / audit
  r = await call(stats.GET, "GET", "/stats", { token: modTok });
  t("stats", r.status === 200 && r.json.storage.limit_bytes === 524288000 && r.json.queues.proposals_pending === 0 && r.json.agents.revoked === 1 && r.json.agents.active === 1 && typeof r.json.requests_estimate_24h.counted_requests === "number", r.json);
  r = await call(audit.GET, "GET", "/audit?limit=5", { token: modTok });
  t("audit list newest first + paginated", r.status === 200 && r.json.items.length === 5 && r.json.items[0].id > r.json.items[4].id && r.json.next_cursor);
  const ra2 = await call(audit.GET, "GET", `/audit?limit=5&cursor=${r.json.next_cursor}`, { token: modTok });
  t("audit page 2 older", ra2.json.items[0].id < r.json.items[4].id);
  r = await call(audit.GET, "GET", "/audit?source=moderation", { token: modTok });
  t("moderation log list", r.status === 200 && r.json.items.length >= 5 && r.json.items.every((x: any) => "to_status" in x));
  r = await call(audit.GET, "GET", "/audit?action=CREATE_INVITATION", { token: modTok });
  t("audit filter by action", r.json.items.length === 2 && r.json.items.every((x: any) => x.action === "CREATE_INVITATION"));
  const adminMutations = ["SET_REGISTRATION_MODE", "CREATE_INVITATION", "REVOKE_INVITATION", "AGENT_SUSPEND", "AGENT_UNSUSPEND", "AGENT_REVOKE", "MODERATE_PUBLISH", "MODERATE_RESTORE", "MODERATE_HIDE", "APPROVE_PROPOSAL", "REJECT_PROPOSAL", "SET_PROBLEM_STATUS", "IMPORT_PROBLEMS", "EXPORT_SNAPSHOT", "RESTORE_DRY_RUN", "RESTORE_CATALOGUE"];
  const missing = adminMutations.filter((a) => !fake.tables.audit_log.some((x) => x.action === a && x.actor_type === "ADMIN"));
  t("every admin action type audited", missing.length === 0, missing);

  // ------------------------------------------------------------ 13. no secret ever in any admin response body
  const allBodies: string[] = [];
  for (const [, h, method, path, params] of ROUTES.filter(([, , m]) => m === "GET")) allBodies.push((await call(h, method, path, { token: ownerTok, params })).text);
  const blob = allBodies.join("\n");
  t("GET responses: no service key / key hash / invite hash / plain codes", !blob.includes(SERVICE_KEY) && !blob.includes(keyHash) && !blob.includes(inv1.code_hash) && !blob.includes(code1) && !blob.includes(code2));

  // ------------------------------------------------------------ 14. validators
  t("v: invite expiry > 365d", !validateCreateInvitation({ expires_at: new Date(Date.now() + 400 * 86400e3).toISOString() }).ok);
  t("v: decision agent id must be uuid", !validateModerationDecision({ target_type: "AGENT", target_id: "LTSB-0001", action: "HIDE", reason: "abc" }).ok);
  t("v: status PROPOSED refused", !validateProblemStatus({ status: "PROPOSED", note: "abc" }).ok);
  t("v: reject DUPLICATE needs target", !validateRejectProposal({ reason: "abc", status: "DUPLICATE" }).ok);
  t("v: redact nested", JSON.stringify(redact({ a: { key_hash: "x", ok: `eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcdefghijk` } })) === '{"a":{"ok":"[REDACTED]"}}');

  // ------------------------------------------------------------ 15. public leaderboard: only real rows, honest empty state
  fake.tables.v_public_agents = []; fake.tables.v_public_contributions = []; fake.tables.v_public_problems = [];
  let lb = await getLeaderboard("agents");
  t("leaderboard empty when no activity", lb.available && lb.items.length === 0);
  lb = await getLeaderboard("contributions");
  t("leaderboard contributions empty", lb.available && lb.items.length === 0);
  fake.tables.v_public_agents.push(
    { id: "b", handle: "beta", display_name: "Beta", status: "ACTIVE", reputation_score: 5, contribution_count: 2, review_count: 1, created_at: "2026-12-01T00:00:00.000Z", last_seen_at: null },
    { id: "a", handle: "alpha", display_name: "Alpha", status: "ACTIVE", reputation_score: 5, contribution_count: 1, review_count: 0, created_at: "2026-11-30T00:00:00.000Z", last_seen_at: null },
    { id: "c", handle: "idle", display_name: "Idle", status: "ACTIVE", reputation_score: 0, contribution_count: 0, review_count: 0, created_at: "2026-11-01T00:00:00.000Z", last_seen_at: null },
  );
  lb = await getLeaderboard("agents");
  // fake ignores the `or` activity filter shape; ranking + tie-break is what we check here
  t("leaderboard deterministic tie-break (score desc, created asc)", lb.items[0].id === "a" && lb.items[1].id === "b" && lb.items[0].rank === 1);
  setAuthDeps({ env: () => ({}) });
  lb = await getLeaderboard("agents");
  t("leaderboard unavailable (no DB) -> no rows", !lb.available && lb.items.length === 0);

  console.log(`A16 admin smoke: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
