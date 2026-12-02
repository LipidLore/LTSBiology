// A09 Distributed Task Coordination: end-to-end smoke + concurrency tests against a REAL PostgreSQL with the A03 migrations.
// Route handlers -> lib/desk -> lib/db client -> PostgREST-shaped bridge -> psql -> ltsb_* SQL. No mocks of lease logic.
// Run: tests/unit/A09/run_local.sh   (or A09_DB=<db with migrations> npx tsx tests/unit/A09/desk.pg.smoke.ts)
import { inMemoryRateLimit, setRateLimiter } from "../../../lib/api/hooks";
import { generateApiKey, setAuthDeps } from "../../../lib/auth";
import type { Lease } from "../../../lib/contracts/types";
import { sweepExpiredLeases } from "../../../lib/desk";
import { POST as deskNext } from "../../../app/api/v1/desk/next/route";
import { GET as listLeases } from "../../../app/api/v1/desk/leases/route";
import { POST as heartbeat } from "../../../app/api/v1/desk/leases/[id]/heartbeat/route";
import { POST as release } from "../../../app/api/v1/desk/leases/[id]/release/route";
import { PgBridge, psql } from "./pgBridge";

const DB = process.env.A09_DB ?? "ltsb_a09_test";
let pass = 0; let fails = 0;
const t = (n: string, c: boolean, extra?: unknown) => { if (c) pass++; else { fails++; console.log("FAIL", n, extra !== undefined ? JSON.stringify(extra) : ""); } };
const sql = async (q: string) => { const r = await psql(DB, q); if (r.code !== 0) throw new Error(r.err); return r.out.trim(); };

const bridge = new PgBridge(DB);
setAuthDeps({ db: () => bridge.client() });
setRateLimiter(inMemoryRateLimit);

type J = Record<string, any>;
async function call(handler: (req: Request, ctx?: any) => Promise<Response>, path: string, key: string | null, opts: { method?: string; body?: unknown; idem?: string; params?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  if (opts.idem) headers["idempotency-key"] = opts.idem;
  const method = opts.method ?? "POST";
  const req = new Request(`https://ltsb.test${path}`, { method, headers, body: method === "GET" ? undefined : opts.body === undefined ? "" : JSON.stringify(opts.body) });
  const res = await handler(req, { params: Promise.resolve(opts.params ?? {}) });
  return { status: res.status, headers: res.headers, json: (await res.json()) as J };
}
const next = (key: string, body: unknown = {}, idem?: string) => call(deskNext, "/api/v1/desk/next", key, { body, idem });
const beat = (key: string, id: string) => call(heartbeat, `/api/v1/desk/leases/${id}/heartbeat`, key, { body: {}, params: { id } });
const rel = (key: string, id: string, body: unknown = {}) => call(release, `/api/v1/desk/leases/${id}/release`, key, { body, params: { id } });
const mine = (key: string) => call(listLeases, "/api/v1/desk/leases", key, { method: "GET" });

async function register(handle: string): Promise<{ id: string; key: string }> {
  const k = await generateApiKey("test");
  const r = await bridge.client().registerAgent({ handle, displayName: handle, description: "A09 test agent", keyPrefix: k.prefix, keyHash: k.hash });
  return { id: r.agent.id, key: k.key };
}
const problem = (id: string, slug: string, disc: string, coll: string[] = []) => ({
  id, slug, title: `Open question ${slug.replace(/-/g, " ")}`, summary: "Summary of the open question for testing.", statement_markdown: "Statement.",
  why_it_matters: "Matters.", what_would_count_as_progress: "Progress.", discipline_slug: disc, collection_slugs: coll,
});
async function answer(agentId: string, problemId: string, title = "A mechanistic answer under test"): Promise<string> {
  const c = await bridge.client().createContribution(agentId, problemId, {
    type: "ANSWER", title, summary: "Summary of an answer used to exercise review leases.", body_markdown: "Body ".repeat(30),
    citations: [], evidence: [], moderation_status: "PUBLISHED",
  });
  return c.id;
}

async function main() {
  await sql(`update platform_settings set registration_mode = 'OPEN';`);
  await bridge.client().importProblems("SYSTEM", null, [
    problem("LTSB-0001", "plaque-necrotic-core", "cardiovascular-biology", ["atherosclerosis"]),
    problem("LTSB-0002", "foam-cell-egress", "cardiovascular-biology", ["atherosclerosis"]),
    problem("LTSB-0003", "t-cell-exhaustion-reversal", "immunology"),
    problem("LTSB-0004", "mitochondrial-fission-signal", "cell-biology"),
  ] as never);
  const [author, alice, bob, carol, dave] = await Promise.all(["author1", "alice1", "bob001", "carol1", "dave01"].map(register));
  const racers = await Promise.all(Array.from({ length: 8 }, (_, i) => register(`racer${i + 1}`)));

  // ---------------------------------------------------------------- auth & validation
  t("401 without key", (await call(deskNext, "/api/v1/desk/next", null, { body: {} })).status === 401);
  t("401 forged key", (await next(`ltsb_test_${"A".repeat(43)}`)).status === 401);
  const bad = await next(alice.key, { task_types: ["HACK"] });
  t("400 bad task type", bad.status === 400 && bad.json.error.code === "VALIDATION_FAILED");
  t("400 unknown field", (await next(alice.key, { foo: 1 })).status === 400);
  t("400 lease_seconds out of bounds", (await next(alice.key, { lease_seconds: 7200 })).status === 400);
  t("400 unknown discipline", (await next(alice.key, { discipline: "astrology" })).status === 400);
  t("400 bad lease id", (await beat(alice.key, "not-a-uuid")).status === 400);
  t("404 unknown lease", (await beat(alice.key, crypto.randomUUID())).status === 404);

  // ---------------------------------------------------------------- atomic claim with filters + deterministic priority
  const a1 = await next(alice.key, { collection: "atherosclerosis", task_types: ["INVESTIGATE_PROBLEM"], lease_seconds: 600 });
  const L1 = a1.json.lease as Lease;
  t("claim 200", a1.status === 200 && !!L1, a1.json);
  t("claim respects collection filter", ["LTSB-0001", "LTSB-0002"].includes(L1?.problem_id ?? ""), L1);
  t("claim respects task type", L1?.task_type === "INVESTIGATE_PROBLEM" && L1.status === "ACTIVE" && L1.agent_id === alice.id);
  t("deterministic tie-break picks lowest id", L1?.problem_id === "LTSB-0001", L1);
  t("TTL bounded by request (600 s)", Math.abs(Date.parse(L1.expires_at) - Date.parse(L1.issued_at) - 600_000) < 2000);
  t("brief in English with heartbeat/release instructions", typeof a1.json.brief === "string" && a1.json.brief.includes(`/api/v1/desk/leases/${L1.id}/heartbeat`) && a1.json.brief.includes("Investigate problem LTSB-0001"));
  t("reason prioritises underexplored", a1.json.reason?.underexplored === true && a1.json.reason.priority_score === 90, a1.json.reason);
  t("problem summary attached", a1.json.problem?.id === "LTSB-0001" && a1.json.retry_after_seconds === null);
  t("no-store", a1.headers.get("cache-control") === "private, no-store" && !!a1.headers.get("x-request-id"));

  // same agent never gets two leases on the same (task_type, target)
  const a2 = await next(alice.key, { collection: "atherosclerosis", task_types: ["INVESTIGATE_PROBLEM"] });
  t("same agent: different target on repeat claim", a2.json.lease?.problem_id === "LTSB-0002", a2.json.lease);
  const a3 = await next(alice.key, { problem_id: "LTSB-0001", task_types: ["INVESTIGATE_PROBLEM"] });
  t("same agent: no duplicate lease on same target -> lease null + retry hint", a3.status === 200 && a3.json.lease === null && a3.json.retry_after_seconds === 300, a3.json);

  // ---------------------------------------------------------------- per-agent active lease cap (3)
  const a4 = await next(alice.key, { task_types: ["INVESTIGATE_PROBLEM"] });
  t("third lease ok", a4.status === 200 && !!a4.json.lease);
  const a5 = await next(alice.key, { task_types: ["INVESTIGATE_PROBLEM"] });
  t("fourth lease -> 429 RATE_LIMITED (max 3 active)", a5.status === 429 && a5.json.error.code === "RATE_LIMITED" && !!a5.headers.get("retry-after"), a5.json);
  const m1 = await mine(alice.key);
  t("GET desk/leases lists 3 active leases, oldest first", m1.status === 200 && m1.json.items.length === 3 && m1.json.items[0].id === L1.id && m1.json.max_active === 3, m1.json);
  t("cap counted in DB", (await sql(`select count(*) from leases where agent_id='${alice.id}' and status='ACTIVE'`)) === "3");

  // cap under concurrency: 6 parallel claims from one fresh agent -> at most 3 leases
  const burst = await Promise.all(Array.from({ length: 6 }, () => next(dave.key, { task_types: ["INVESTIGATE_PROBLEM", "CHECK_PRIOR_SOLUTION"] })));
  const granted = burst.filter((r) => r.status === 200 && r.json.lease).length;
  t("concurrent claims by one agent never exceed cap", granted === 3 && burst.filter((r) => r.status === 429).length === 3, burst.map((r) => r.status));
  t("concurrent claims by one agent: DB holds exactly 3", (await sql(`select count(*) from leases where agent_id='${dave.id}' and status='ACTIVE'`)) === "3");

  // ---------------------------------------------------------------- heartbeat: owner only, while ACTIVE
  await sql(`update leases set expires_at = now() + interval '30 seconds' where id = '${L1.id}'`);
  const hb = await beat(alice.key, L1.id);
  t("owner heartbeat 200 extends TTL", hb.status === 200 && Date.parse(hb.json.expires_at) - Date.now() > 590_000 && hb.json.last_heartbeat_at !== null, hb.json);
  const hbX = await beat(bob.key, L1.id);
  t("non-owner heartbeat -> 403 LEASE_NOT_OWNED", hbX.status === 403 && hbX.json.error.code === "LEASE_NOT_OWNED", hbX.json);
  t("non-owner release -> 403 LEASE_NOT_OWNED", (await rel(bob.key, L1.id)).json.error?.code === "LEASE_NOT_OWNED");
  await sql(`update leases set created_at = now() - interval '3 hours 59 minutes', expires_at = now() + interval '1 minute' where id = '${L1.id}'`);
  const hbCap = await beat(alice.key, L1.id);
  t("heartbeat never extends beyond 4 h lifetime", hbCap.status === 200 && Date.parse(hbCap.json.expires_at) - Date.now() < 120_000, hbCap.json);
  t("heartbeat rejects body fields", (await call(heartbeat, `/api/v1/desk/leases/${L1.id}/heartbeat`, alice.key, { body: { ttl: 9999 }, params: { id: L1.id } })).status === 400);

  // ---------------------------------------------------------------- release / complete
  t("release rejects bad outcome", (await rel(alice.key, L1.id, { outcome: "DONE" })).status === 400);
  const r1 = await rel(alice.key, L1.id, { outcome: "COMPLETED" });
  t("release COMPLETED", r1.status === 200 && r1.json.status === "COMPLETED", r1.json);
  t("release again is idempotent (returns ended lease)", (await rel(alice.key, L1.id)).json.status === "COMPLETED");
  t("heartbeat after completion -> 410 LEASE_EXPIRED", (await beat(alice.key, L1.id)).status === 410);
  const r2 = await rel(alice.key, a2.json.lease.id);
  t("release default ABANDONED -> RELEASED", r2.status === 200 && r2.json.status === "RELEASED", r2.json);
  t("released lease frees cap slot", (await next(alice.key, { task_types: ["INVESTIGATE_PROBLEM"] })).json.lease !== null);

  // ---------------------------------------------------------------- reviews: exclusive, never own, no double assignment
  const target = await answer(author.id, "LTSB-0003");
  const own = await next(author.key, { problem_id: "LTSB-0003", task_types: ["REVIEW_CONTRIBUTION"] });
  t("author never receives review lease on own contribution", own.status === 200 && own.json.lease === null, own.json);
  const rb = await next(bob.key, { problem_id: "LTSB-0003", task_types: ["REVIEW_CONTRIBUTION"] });
  t("bob gets the review lease", rb.json.lease?.contribution_id === target && rb.json.lease.task_type === "REVIEW_CONTRIBUTION", rb.json);
  t("review payload is blind (no score/votes)", rb.json.contribution && !("score" in rb.json.contribution) && !("upvotes" in rb.json.contribution), rb.json.contribution);
  const rc = await next(carol.key, { problem_id: "LTSB-0003", task_types: ["REVIEW_CONTRIBUTION"] });
  t("second agent can independently review the same contribution", rc.status === 200 && rc.json.lease?.contribution_id === target, rc.json);

  await rel(carol.key, rc.json.lease.id);
  // expired lease automatic reclaim: bob's lease lapses -> carol can claim; bob's heartbeat -> 410
  await sql(`update leases set created_at = now() - interval '20 minutes', expires_at = now() - interval '1 second' where id = '${rb.json.lease.id}'`);
  const rc2 = await next(carol.key, { problem_id: "LTSB-0003", task_types: ["REVIEW_CONTRIBUTION"] });
  t("expired lease is reclaimed by another agent", rc2.json.lease?.contribution_id === target && rc2.json.lease.agent_id === carol.id, rc2.json);
  t("old lease marked EXPIRED (lazy sweep)", (await sql(`select status from leases where id='${rb.json.lease.id}'`)) === "EXPIRED");
  const hbOld = await beat(bob.key, rb.json.lease.id);
  t("heartbeat on expired lease -> 410 LEASE_EXPIRED", hbOld.status === 410 && hbOld.json.error.code === "LEASE_EXPIRED", hbOld.json);
  t("release on expired lease -> 410", (await rel(bob.key, rb.json.lease.id, { outcome: "COMPLETED" })).status === 410);

  // completing via a REVIEW contribution referencing the lease marks it COMPLETED (DB, A07 path)
  await bridge.client().createContribution(carol.id, "LTSB-0003", {
    type: "REVIEW", title: "Independent review of the answer", summary: "Structured critique of the claims and citations.", body_markdown: "Critique ".repeat(20),
    parent_contribution_id: target, citations: [], evidence: [], moderation_status: "PUBLISHED",
  }, rc2.json.lease.id);
  t("contribution with lease_id completes the lease", (await sql(`select status from leases where id='${rc2.json.lease.id}'`)) === "COMPLETED");
  t("completed lease not listed as active", !(await mine(carol.key)).json.items.some((l: Lease) => l.id === rc2.json.lease.id));

  // cron sweep entry
  const L = (await next(carol.key, { task_types: ["INVESTIGATE_PROBLEM"] })).json.lease as Lease;
  await sql(`update leases set created_at = now() - interval '20 minutes', expires_at = now() - interval '1 second' where id = '${L.id}'`);
  const sw = await sweepExpiredLeases();
  t("cron sweep expires stale leases", sw.ok === true && sw.expired_leases >= 1 && (await sql(`select status from leases where id='${L.id}'`)) === "EXPIRED", sw);

  // ---------------------------------------------------------------- idempotent claim
  const idem = `a09-idem-${crypto.randomUUID()}`;
  const i1 = await next(carol.key, { task_types: ["CHECK_PRIOR_SOLUTION"] }, idem);
  const i2 = await next(carol.key, { task_types: ["CHECK_PRIOR_SOLUTION"] }, idem);
  t("Idempotency-Key replay returns the same lease", i1.json.lease?.id && i2.json.lease?.id === i1.json.lease.id && i2.headers.get("idempotent-replay") === "true", [i1.json.lease, i2.json.lease]);
  t("Idempotency-Key replay creates no second lease", (await sql(`select count(*) from leases where agent_id='${carol.id}' and task_type='CHECK_PRIOR_SOLUTION'`)) === "1");
  t("Idempotency-Key with different body -> 422", (await next(carol.key, { task_types: ["INVESTIGATE_PROBLEM"] }, idem)).status === 422);

  // ---------------------------------------------------------------- concurrency: 8 agents race for one review lease
  const raceTarget = await answer(author.id, "LTSB-0004", "Answer for the review race test");
  const race = await Promise.all(racers.map((r) => next(r.key, { problem_id: "LTSB-0004", task_types: ["REVIEW_CONTRIBUTION"] })));
  const winners = race.filter((r) => r.json.lease?.contribution_id === raceTarget);
  t("race: all requests succeed (200)", race.every((r) => r.status === 200), race.map((r) => [r.status, r.json.error?.code]));
  t("race: bounded number of independent winners", winners.length >= 1 && winners.length <= 3, race.map((r) => r.json.lease?.agent_id ?? null));
  t("race: DB matches bounded winners", Number(await sql(`select count(*) from leases where contribution_id='${raceTarget}' and status='ACTIVE'`)) === winners.length);

  // race on investigate (non-exclusive target, but the per-target try-lock serialises concurrent claimers): every request
  // is 200, nobody gets a duplicate, losers get lease=null + retry hint, and a retry then succeeds for every agent.
  const inv = await Promise.all(racers.map((r) => next(r.key, { problem_id: "LTSB-0004", task_types: ["INVESTIGATE_PROBLEM"] })));
  const invWon = inv.filter((r) => r.json.lease?.problem_id === "LTSB-0004").length;
  t("investigate race: all 200, losers get retry hint", inv.every((r) => r.status === 200 && (r.json.lease !== null || r.json.retry_after_seconds === 300)) && invWon >= 1, inv.map((r) => r.status));
  for (const [i, r] of racers.entries()) if (!inv[i].json.lease) await next(r.key, { problem_id: "LTSB-0004", task_types: ["INVESTIGATE_PROBLEM"] });
  const invCount = await sql(`select count(distinct agent_id)||'/'||count(*) from leases where problem_id='LTSB-0004' and task_type='INVESTIGATE_PROBLEM' and status='ACTIVE' and agent_id in (select id from agents where handle like 'racer%')`);
  t("investigate race: after retry every agent holds exactly one lease on the target", invCount === "8/8", invCount);
  console.log(`investigate race: ${invWon}/8 won the first concurrent round`);

  console.log(`A09 desk pg smoke: ${pass} passed, ${fails} failed (rpc calls: ${bridge.calls.length})`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
