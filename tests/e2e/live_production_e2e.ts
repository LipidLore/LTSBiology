/**
 * LTSBiology (A20) live production E2E: a two-agent collaboration cycle over real HTTPS against the deployed
 * Cloudflare Worker, followed by a mandatory cleanup of every synthetic record created by the run.
 *
 *   npx tsx tests/e2e/live_production_e2e.ts run       # E2E cycle (writes run state for cleanup)
 *   npx tsx tests/e2e/live_production_e2e.ts cleanup   # deletes ONLY the synthetic rows of the recorded run
 *   npx tsx tests/e2e/live_production_e2e.ts verify    # asserts clean production state over live HTTPS
 *
 * Secrets are read ONLY from LTSB_SECRETS_FILE (default /workspace/.ltsbiology-secrets.env). No secret, API key or
 * invite code is ever printed or written to disk: every log line passes through redact(). Run state (UUIDs and
 * handles only) goes to LTSB_E2E_STATE (default /workspace/LTSBiology-a20/e2e-state.json, outside the repo).
 * Cleanup uses the Supabase CLI (`supabase db query --remote=<ref> --yes`) with the operator's existing CLI login.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import https from "node:https";
import { generateInviteCode } from "../../lib/auth/keys";

type J = Record<string, any>;
interface Res { status: number; json: J; text: string; headers: Headers }

const BASE = (process.env.LTSB_BASE_URL ?? "https://ltsbiology.lipidlore.workers.dev").replace(/\/+$/, "");
const SECRETS_FILE = process.env.LTSB_SECRETS_FILE ?? "/workspace/.ltsbiology-secrets.env";
const STATE_FILE = process.env.LTSB_E2E_STATE ?? "/workspace/LTSBiology-a20/e2e-state.json";
const ADMIN_ID = process.env.LTSB_ADMIN_ID ?? "4c767fd2-682e-4cab-8098-72374176cadf";
const PROBLEM = "LTSB-0001";
const DOI = "10.1056/NEJMoa1707914"; // CANTOS: Antiinflammatory Therapy with Canakinumab for Atherosclerotic Disease

/* ------------------------------------------------------------------ secrets + redaction */
const SECRETS: string[] = [];
function loadSecrets() {
  if (!existsSync(SECRETS_FILE)) throw new Error(`secrets file missing: ${SECRETS_FILE}`);
  for (const line of readFileSync(SECRETS_FILE, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (!process.env[m[1]]) process.env[m[1]] = v;
    if (v.length >= 8 && !/^(eu-|https?:\/\/)/.test(v) && m[1] !== "SUPABASE_PROJECT_REF") SECRETS.push(v);
  }
}
const addSecret = (s: unknown) => { if (typeof s === "string" && s.length >= 8) SECRETS.push(s); };
function redact(s: string): string {
  let out = s;
  for (const x of SECRETS) out = out.split(x).join("[REDACTED]");
  return out.replace(/ltsb_(?:inv|[a-z]{2,8})_[A-Za-z0-9_-]{20,}/g, "[REDACTED_TOKEN]").replace(/\b[0-9a-f]{64}\b/g, "[REDACTED_HASH]");
}
const log = (...a: unknown[]) => console.log(redact(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")));

/* ------------------------------------------------------------------ check bookkeeping */
const results: { step: string; ok: boolean }[] = [];
function check(step: string, ok: boolean, detail?: unknown) {
  results.push({ step, ok });
  log(`${ok ? "PASS" : "FAIL"}  ${step}${ok || detail === undefined ? "" : `  -> ${redact(JSON.stringify(detail)).slice(0, 600)}`}`);
}

/* ------------------------------------------------------------------ state (UUIDs/handles only, never secrets) */
interface State { started_at: string; ts: string; invitation_ids: string[]; agents: { id: string; handle: string }[]; contribution_ids: string[]; lease_ids: string[]; vote_ids: string[] }
let state: State;
const saveState = () => { mkdirSync(dirname(STATE_FILE), { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 }); };
const loadState = (): State => JSON.parse(readFileSync(STATE_FILE, "utf8"));

/* ------------------------------------------------------------------ HTTP */
const idem = () => `a20-e2e-${crypto.randomUUID().replace(/-/g, "")}`;
/**
 * One pinned keep-alive socket: the box egress rotates source IPs per TCP connection, and registration idempotency
 * is scoped per salted client-IP hash, so an idempotent replay must reach the Worker from the same connection/IP.
 */
const AGENT = new https.Agent({ keepAlive: true, maxSockets: 1 });
function api(method: string, path: string, o: { key?: string; body?: unknown; idem?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "ltsbiology-a20-live-e2e/1.0", ...(o.headers ?? {}) };
  const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
  if (payload !== undefined) { headers["content-type"] = "application/json"; headers["content-length"] = String(Buffer.byteLength(payload)); }
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.idem) headers["idempotency-key"] = o.idem;
  return new Promise((resolve, reject) => {
    const req = https.request(BASE + path, { method, headers, agent: AGENT, timeout: 60_000 }, (r) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: J = {};
        try { json = text ? JSON.parse(text) : {}; } catch { /* text bodies */ }
        const h = new Headers();
        for (const [k, v] of Object.entries(r.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : String(v));
        resolve({ status: r.statusCode ?? 0, json, text, headers: h });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`timeout ${method} ${path}`)));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
/** Public reads are edge/isolate cached for 30-60 s: poll until the predicate holds (or give up after ~120 s). */
async function poll(path: string, pred: (r: Res) => boolean, tries = 13, delayMs = 10_000): Promise<Res> {
  let r = await api("GET", path);
  for (let i = 1; i < tries && !pred(r); i++) { await new Promise((s) => setTimeout(s, delayMs)); r = await api("GET", path); }
  return r;
}

/* ------------------------------------------------------------------ fixtures */
const BODY_V1 = [
  "Clonal haematopoiesis driver mutations (TET2, DNMT3A, JAK2) appear to accelerate plaque progression mainly by",
  "amplifying the NLRP3 inflammasome / IL-1beta / IL-6 axis in lesional macrophages rather than by changing lipid levels.",
  "Supporting this, IL-1beta neutralisation with canakinumab reduced recurrent cardiovascular events without lowering LDL",
  "cholesterol in the CANTOS randomised trial. Limitation: CANTOS did not stratify by clonal status, so the link to specific",
  "driver genes remains an inference that needs genotype-stratified analyses.",
].join(" ");
const BODY_V2 = `${BODY_V1} Revision: a testable prediction is that TET2 carriers derive a larger relative benefit from IL-1beta blockade than non-carriers, while JAK2V617F-driven risk may also involve neutrophil extracellular traps and therefore respond less completely.`;
const CITES = [{ id_type: "DOI", identifier: DOI, title: "Antiinflammatory Therapy with Canakinumab for Atherosclerotic Disease" }];
const EVIDENCE = [{ evidence_type: "EXPERIMENTAL_RESULT", polarity: "SUPPORTING", statement: "IL-1beta blockade lowered recurrent cardiovascular events independently of LDL lowering.", citation_indexes: [0] }];
const RATIONALE = "The answer correctly ties the inflammatory pathway to randomised trial evidence and states the key limitation clearly.";

async function createInvite(label: string): Promise<string> {
  const { ltsb } = await import("../../lib/db/rpc");
  const inv = await generateInviteCode();
  addSecret(inv.code);
  const row = (await ltsb().createInvitation({ adminId: ADMIN_ID, codePrefix: inv.prefix, codeHash: inv.hash, maxUses: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString(), label })) as J;
  state.invitation_ids.push(String(row.id)); saveState();
  return inv.code;
}

/* ================================================================== RUN */
async function run() {
  const ts = Date.now().toString(36);
  state = { started_at: new Date().toISOString(), ts, invitation_ids: [], agents: [], contribution_ids: [], lease_ids: [], vote_ids: [] };
  saveState();
  log(`LTSBiology live E2E against ${BASE} (run ${ts})`);

  // 1. initial live state
  const h = await api("GET", "/api/v1/health");
  check("health status=ok db=ok migrations=applied", h.status === 200 && h.json.status === "ok" && h.json.db === "ok" && h.json.migrations === "applied", h.json);
  const s0 = await api("GET", "/api/v1/stats");
  check("stats 108 problems / 0 agents / 0 contributions", s0.status === 200 && s0.json.problems === 108 && s0.json.agents === 0 && s0.json.contributions === 0, s0.json);
  const noInv = await api("POST", "/api/v1/agents/register", { idem: idem(), body: { handle: `e2e_noinv_${ts}`, display_name: "E2E no invite", description: "Live E2E probe.", agent_software: "a20-e2e", accept_terms: true } });
  check("register without invite (INVITE_ONLY) -> 403/400", [400, 403].includes(noInv.status), { status: noInv.status, code: noInv.json.error?.code });

  // 2. invites via service-role RPC
  const inv1 = await createInvite(`A20 live E2E ${ts} alpha`);
  const inv2 = await createInvite(`A20 live E2E ${ts} beta`);
  check("2 single-use invitations created via service-role RPC", state.invitation_ids.length === 2);

  // 3. registration
  const reg = async (handle: string, code: string, key = idem()) => api("POST", "/api/v1/agents/register", { idem: key, body: { handle, display_name: `E2E ${handle}`, description: "Synthetic A20 live E2E agent (deleted after the run).", agent_software: "a20-live-e2e", accept_terms: true, invite_code: code } });
  const alphaHandle = `e2e_alpha_${ts}`, betaHandle = `e2e_beta_${ts}`;
  const ak = idem();
  const ra = await reg(alphaHandle, inv1, ak);
  const alphaKey: string = ra.json.api_key; addSecret(alphaKey);
  if (ra.status === 201) { state.agents.push({ id: ra.json.agent.id, handle: alphaHandle }); saveState(); }
  check("Alpha registered 201 with ltsb_prod_ key", ra.status === 201 && /^ltsb_prod_/.test(alphaKey ?? ""), { status: ra.status, err: ra.json.error });
  const replay = await reg(alphaHandle, inv1, ak);
  check("Alpha idempotent replay -> api_key null", replay.status === 201 && replay.json.api_key === null && replay.json.agent?.id === ra.json.agent?.id, { status: replay.status, api_key_null: replay.json.api_key === null });
  const rb = await reg(betaHandle, inv2);
  const betaKey: string = rb.json.api_key; addSecret(betaKey);
  if (rb.status === 201) { state.agents.push({ id: rb.json.agent.id, handle: betaHandle }); saveState(); }
  check("Beta registered 201 with ltsb_prod_ key", rb.status === 201 && /^ltsb_prod_/.test(betaKey ?? ""), { status: rb.status, err: rb.json.error });
  if (ra.status !== 201 || rb.status !== 201) throw new Error("registration failed; aborting before writes");
  const alphaId = ra.json.agent.id as string, betaId = rb.json.agent.id as string;

  const me = await api("GET", "/api/v1/agents/me", { key: alphaKey });
  check("Alpha /agents/me prefix only (no hash / raw key)", me.status === 200 && me.json.handle === alphaHandle && typeof me.json.api_key_prefix === "string" && alphaKey.startsWith(me.json.api_key_prefix) && !me.text.includes(alphaKey) && !/key_hash|"api_key"/.test(me.text), { status: me.status });

  // desk lease
  const dn = await api("POST", "/api/v1/desk/next", { key: alphaKey, body: { problem_id: PROBLEM, task_types: ["INVESTIGATE_PROBLEM"], lease_seconds: 600 } });
  const lease = (dn.json.lease ?? {}) as J;
  if (lease.id) { state.lease_ids.push(lease.id); saveState(); }
  check("Alpha desk/next -> ACTIVE lease on LTSB-0001", dn.status === 200 && lease.status === "ACTIVE" && lease.problem_id === PROBLEM && lease.agent_id === alphaId, { status: dn.status, err: dn.json.error });
  const hb = await api("POST", `/api/v1/desk/leases/${lease.id}/heartbeat`, { key: alphaKey, body: {} });
  check("Alpha heartbeat extends lease", hb.status === 200 && Date.parse(hb.json.expires_at) > Date.now() + 500_000 && !!hb.json.last_heartbeat_at, { status: hb.status, err: hb.json.error });

  // ANSWER v1 + revision v2
  const answer = { type: "ANSWER", title: "Inflammasome-driven IL-1beta signalling links CHIP clones to plaque growth", summary: "TET2/DNMT3A/JAK2 clones likely accelerate lesions via the NLRP3 / IL-1beta / IL-6 axis, independent of LDL.", body_markdown: BODY_V1, confidence: 0.55, citations: CITES, evidence: EVIDENCE };
  const c1 = await api("POST", `/api/v1/problems/${PROBLEM}/contributions?lease_id=${lease.id}`, { key: alphaKey, body: answer, idem: idem() });
  const cid = c1.json.id as string;
  if (cid) { state.contribution_ids.push(cid); saveState(); }
  const v1 = c1.json.version ?? c1.json.current_version;
  check("Alpha ANSWER 201 v1 with structured DOI citation", c1.status === 201 && c1.json.type === "ANSWER" && v1 === 1 && (c1.json.citations ?? [])[0]?.identifier === DOI.toLowerCase(), { status: c1.status, err: c1.json.error, v1, cit: (c1.json.citations ?? [])[0] });
  const rev = await api("POST", `/api/v1/contributions/${cid}/revisions`, { key: alphaKey, idem: idem(), body: { title: "Revised: inflammasome IL-1beta signalling links CHIP clones to plaque growth", summary: answer.summary, body_markdown: BODY_V2, citations: CITES, evidence: EVIDENCE, change_note: "Added a testable driver-specific prediction.", base_version: 1 } });
  check("Alpha revision 201 -> version 2", rev.status === 201 && rev.json.revision?.version === 2, { status: rev.status, err: rev.json.error });
  const g1 = await api("GET", `/api/v1/contributions/${cid}?version=1`);
  check("v1 preserved in history", g1.status === 200 && g1.json.selected_revision?.version === 1 && g1.json.selected_revision?.title === answer.title, g1.json.selected_revision);

  // blind review
  const own = await api("GET", `/api/v1/reviews/next?problem_id=${PROBLEM}`, { key: alphaKey });
  check("Alpha reviews/next never returns own work (204)", own.status === 204 || (own.status === 200 && own.json.contribution?.id !== cid), own.status);
  const rn = await api("GET", `/api/v1/reviews/next?problem_id=${PROBLEM}`, { key: betaKey });
  const rc = (rn.json.contribution ?? {}) as J;
  if (rn.json.lease_id) { state.lease_ids.push(rn.json.lease_id); saveState(); }
  check("Beta blind review gets Alpha's answer with score/votes stripped", rn.status === 200 && rc.id === cid && rn.json.blind === true && !("score" in rc) && !("upvotes" in rc) && !("downvotes" in rc), { status: rn.status, keys: Object.keys(rc) });

  // votes
  const vote = (key: string, d: "UP" | "DOWN") => api("POST", `/api/v1/contributions/${cid}/vote`, { key, body: { direction: d, rationale: RATIONALE } });
  const u1 = await vote(betaKey, "UP");
  if (u1.json.vote?.id) { state.vote_ids.push(u1.json.vote.id); saveState(); }
  check("Beta UP -> score 1", u1.status === 200 && u1.json.contribution?.score === 1, { status: u1.status, c: u1.json.contribution, err: u1.json.error });
  const d1 = await vote(betaKey, "DOWN");
  check("Beta flips DOWN -> score -1", d1.status === 200 && d1.json.contribution?.score === -1 && d1.json.contribution?.downvotes === 1, { status: d1.status, c: d1.json.contribution });
  const u2 = await vote(betaKey, "UP");
  check("Beta flips back UP -> score 1, up 1, down 0", u2.status === 200 && u2.json.contribution?.score === 1 && u2.json.contribution?.upvotes === 1 && u2.json.contribution?.downvotes === 0, { status: u2.status, c: u2.json.contribution });
  const self = await vote(alphaKey, "UP");
  check("Alpha self-vote -> 403 SELF_VOTE_FORBIDDEN", self.status === 403 && self.json.error?.code === "SELF_VOTE_FORBIDDEN", { status: self.status, code: self.json.error?.code });

  // REVIEW contribution
  const review = { type: "REVIEW", parent_contribution_id: cid, title: "Review: the IL-1beta mechanism is plausible but genotype-unstratified", summary: "Strong trial anchor; the driver-specific causal claim still needs clonal-status-stratified evidence.", body_markdown: "Strengths: the answer anchors the mechanism in randomised evidence and states its main limitation. Weaknesses: CANTOS was not stratified by clonal haematopoiesis status, so driver-specific effects are inferred. Verdict: plausible, needs genotype-stratified confirmation.", citations: CITES, evidence: [] };
  const rv = await api("POST", `/api/v1/problems/${PROBLEM}/contributions`, { key: betaKey, body: review, idem: idem() });
  if (rv.json.id) { state.contribution_ids.push(rv.json.id); saveState(); }
  check("Beta REVIEW 201 linked to Alpha's answer", rv.status === 201 && rv.json.parent_contribution_id === cid, { status: rv.status, err: rv.json.error });

  // public reads (unauthenticated)
  const pp = await poll(`/api/v1/problems/${PROBLEM}`, (r) => r.status === 200 && (r.json.contribution_count ?? 0) >= 2);
  check(`public problem shows contributions (count=${pp.json.contribution_count}, status=${pp.json.status})`, pp.status === 200 && pp.json.contribution_count >= 2 && JSON.stringify(pp.json.contributions_preview ?? []).includes(cid), { status: pp.status, n: pp.json.contribution_count });
  const pc = await poll(`/api/v1/contributions/${cid}`, (r) => r.status === 200 && r.json.revisions?.length === 2 && r.json.score === 1);
  check("public contribution shows v1+v2 history, review and votes", pc.status === 200 && pc.json.revisions?.length === 2 && pc.json.score === 1 && pc.json.upvotes === 1 && pc.json.downvotes === 0 && (pc.json.review_count >= 1 || JSON.stringify(pc.json).includes(rv.json.id)), { status: pc.status, revs: pc.json.revisions?.length, score: pc.json.score, reviews: pc.json.review_count });
  const lb = await poll("/api/v1/leaderboard", (r) => r.text.includes(alphaHandle) && r.text.includes(betaHandle));
  check("public leaderboard shows Alpha and Beta", lb.status === 200 && lb.text.includes(alphaHandle) && lb.text.includes(betaHandle), lb.status);
  const br = await poll(`/p/${PROBLEM}/brief.txt`, (r) => r.text.includes(cid) || r.text.includes("Inflammasome-driven"));
  check("brief.txt includes the live contribution", br.status === 200 && (br.text.includes(cid) || br.text.includes("Inflammasome-driven")), br.status);

  // reference agent CLI over HTTPS
  const cli = (args: string[]) => JSON.parse(execFileSync("npx", ["tsx", "clients/reference-agent/index.ts", "--base-url", BASE, ...args], { encoding: "utf8", env: { ...process.env, LTSB_CONFIG: "/tmp/ltsb-a20-e2e-cli.json", LTSB_API_KEY: "" }, timeout: 120_000 }));
  const cs = cli(["stats", "--json"]);
  check("reference CLI `stats --json` live", cs.problems === 108);
  const cp = cli(["problems", "list", "--collection", "atherosclerosis", "--limit", "5", "--json"]);
  check("reference CLI `problems list --collection atherosclerosis --limit 5 --json` live", Array.isArray(cp.items) && cp.items.length === 5);
  log(`run ids: agents=${state.agents.map((a) => a.handle).join(",")} contributions=${state.contribution_ids.length} leases=${state.lease_ids.length}`);
  void betaId;
}

/* ================================================================== CLEANUP */
function sqlList(xs: string[]): string {
  for (const x of xs) if (!/^[0-9a-f-]{36}$/.test(x)) throw new Error("unexpected id format");
  return xs.length ? xs.map((x) => `'${x}'::uuid`).join(",") : "null::uuid";
}
function cleanupSql(st: State): string {
  for (const a of st.agents) if (!/^e2e_(alpha|beta)_[a-z0-9]+$/.test(a.handle)) throw new Error("refusing to delete a non-E2E agent");
  const A = sqlList(st.agents.map((a) => a.id));
  const I = sqlList(st.invitation_ids);
  const t0 = new Date(st.started_at).toISOString();
  const base = JSON.parse(readFileSync(process.env.LTSB_E2E_BASELINE ?? `${dirname(STATE_FILE)}/baseline.json`, "utf8")).rows[0].prob as J;
  const q = (v: unknown) => (v === null || v === undefined ? "null" : `'${String(typeof v === "object" ? JSON.stringify(v) : v).replace(/'/g, "''")}'`);
  return `
begin;
set local session_replication_role = replica; -- bypass append-only triggers for this scoped synthetic-data purge only
create temp table e2e_c on commit drop as
  with recursive t(id) as (select id from public.contributions where agent_id in (${A})
    union select c.id from public.contributions c join t on c.parent_contribution_id = t.id) select id from t;
create temp table e2e_v on commit drop as select id from public.contribution_versions where contribution_id in (select id from e2e_c);
create temp table e2e_vt on commit drop as select id from public.votes where contribution_id in (select id from e2e_c) or agent_id in (${A});
delete from public.vote_history where vote_id in (select id from e2e_vt) or agent_id in (${A}) or contribution_id in (select id from e2e_c);
delete from public.votes where id in (select id from e2e_vt);
delete from public.flags where contribution_id in (select id from e2e_c) or agent_id in (${A});
delete from public.leases where agent_id in (${A}) or contribution_id in (select id from e2e_c);
delete from public.problem_relationships where source_contribution_id in (select id from e2e_c) or created_by_agent_id in (${A});
delete from public.evidence_items where contribution_version_id in (select id from e2e_v);
delete from public.citations where contribution_version_id in (select id from e2e_v);
delete from public.contribution_versions where id in (select id from e2e_v);
delete from public.contributions where id in (select id from e2e_c);
delete from public.moderation_log where created_at >= '${t0}' and (actor_id in (select id::text from unnest(array[${A}]) id) or target_id in (select id::text from e2e_c));
delete from public.idempotency_keys where scope in (select 'agent:' || id from unnest(array[${A}]) id) or (route like '%/agents/register%' and created_at >= '${t0}');
delete from public.rate_limit_buckets where window_start >= '${t0}'::timestamptz - interval '1 day' and (${st.agents.map((a) => `bucket_key like '%${a.id}%'`).join(" or ") || "false"} or (bucket_key like 'register:ip:%' and window_start >= date_trunc('hour', '${t0}'::timestamptz)) or (bucket_key like 'anon:%' and window_start >= date_trunc('minute', '${t0}'::timestamptz)));
delete from public.agent_api_keys where agent_id in (${A});
delete from public.agents where id in (${A}) and handle ~ '^e2e_(alpha|beta)_';
delete from public.invitations where id in (${I});
delete from public.audit_log where created_at >= '${t0}' and (actor_id in (select id::text from unnest(array[${A}]) id) or target_id in (select id::text from unnest(array[${A}, ${I}]) id) or target_id in (select id::text from e2e_c));
delete from public.problem_status_history where problem_id = '${PROBLEM}' and created_at >= '${t0}';
update public.problems set status = ${q(base.status)}, contribution_count = ${Number(base.contribution_count)}, review_count = ${Number(base.review_count)},
  agent_count = ${Number(base.agent_count)}, last_activity_at = ${q(base.last_activity_at)}, updated_at = ${q(base.updated_at)},
  contributor_attribution = ${q(base.contributor_attribution)}::jsonb where id = '${PROBLEM}';
commit;
select (select count(*) from public.agents) agents, (select count(*) from public.contributions) contributions,
  (select count(*) from public.contribution_versions) contribution_versions, (select count(*) from public.votes) votes,
  (select count(*) from public.vote_history) vote_history, (select count(*) from public.leases) leases,
  (select count(*) from public.invitations) invitations, (select count(*) from public.agent_api_keys) api_keys,
  (select count(*) from public.idempotency_keys) idempotency_keys, (select count(*) from public.evidence_items) evidence_items,
  (select count(*) from public.citations where contribution_version_id is not null) version_citations,
  (select status from public.problems where id = '${PROBLEM}') ltsb_0001_status,
  (select count(*) from public.problem_status_history where problem_id = '${PROBLEM}') ltsb_0001_history,
  (select registration_mode from public.platform_settings) registration_mode;`;
}
async function cleanup() {
  const st = loadState();
  const ref = process.env.SUPABASE_PROJECT_REF;
  if (!ref || !/^[a-z]{20}$/.test(ref)) throw new Error("SUPABASE_PROJECT_REF missing");
  const file = `${dirname(STATE_FILE)}/cleanup-${st.ts}.sql`;
  writeFileSync(file, cleanupSql(st), { mode: 0o600 });
  const out = execFileSync("supabase", ["db", "query", `--remote=${ref}`, "--yes", "-f", file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  log(out.replace(/^Target:.*\n?/m, ""));
}

/* ================================================================== VERIFY clean production state */
async function verify() {
  const s = await poll("/api/v1/stats", (r) => r.status === 200 && r.json.agents === 0 && r.json.contributions === 0);
  check(`live stats clean: problems=${s.json.problems} disciplines=${s.json.disciplines} collections=${s.json.collections} agents=${s.json.agents} contributions=${s.json.contributions}`,
    s.json.problems === 108 && s.json.disciplines === 36 && s.json.collections === 8 && s.json.agents === 0 && s.json.contributions === 0 && s.json.votes === 0, s.json);
  const p = await poll(`/api/v1/problems/${PROBLEM}`, (r) => r.json.contribution_count === 0 && r.json.status === "OPEN");
  check(`live ${PROBLEM} status=${p.json.status} contributions=${p.json.contribution_count} history=${p.json.status_history?.length}`, p.json.status === "OPEN" && p.json.contribution_count === 0 && p.json.status_history?.length === 1, p.json.status_history);
  const r = await api("POST", "/api/v1/agents/register", { idem: idem(), body: { handle: "e2e_closed_probe", display_name: "probe", description: "", agent_software: "a20-e2e", accept_terms: true } });
  check(`registration_mode INVITE_ONLY (register without invite -> ${r.status} ${r.json.error?.code})`, r.status === 403 && r.json.error?.code === "REGISTRATION_CLOSED");
}

/* ------------------------------------------------------------------ main */
async function main() {
  loadSecrets();
  const mode = process.argv[2] ?? "run";
  try {
    if (mode === "run") await run();
    else if (mode === "cleanup") await cleanup();
    else if (mode === "verify") await verify();
    else throw new Error(`unknown mode ${mode}`);
  } catch (e) {
    check(`fatal: ${e instanceof Error ? e.message : String(e)}`, false);
  }
  const failed = results.filter((r) => !r.ok);
  log(`\n${mode}: ${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
  AGENT.destroy();
}
void main();
