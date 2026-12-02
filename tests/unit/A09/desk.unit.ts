// A09 offline unit tests (no database): validators, brief builder, response mapping, sweep entry, route wiring.
// Run: npx tsx tests/unit/A09/desk.unit.ts
import { setAuthDeps } from "../../../lib/auth";
import type { ClaimResult } from "../../../lib/db/rpc";
import { DbError } from "../../../lib/db/client";
import { assertLeaseId, buildBrief, leaseFromRow, MAX_ACTIVE_LEASES, sweepExpiredLeases, toDeskNextResult, validateHeartbeatRequest, validateReleaseRequest } from "../../../lib/desk";
import { POST as deskNext } from "../../../app/api/v1/desk/next/route";
import { POST as release } from "../../../app/api/v1/desk/leases/[id]/release/route";

let pass = 0; let fails = 0;
const t = (n: string, c: boolean) => { if (c) pass++; else { fails++; console.log("FAIL", n); } };

const now = Date.parse("2026-12-02T11:00:00.000Z");
const lease = (task_type: any, extra: Record<string, unknown> = {}) => ({
  id: "6f1c2b9e-3c1d-4a5e-9f00-0123456789ab", task_type, problem_id: "LTSB-0012", contribution_id: null, proposal_id: null, status: "ACTIVE" as const,
  agent_id: "0b7a4f3e-1111-4222-8333-444455556666", issued_at: "2026-12-02T11:00:00.000Z", expires_at: "2026-12-02T11:15:00.000Z", last_heartbeat_at: null, ...extra,
});
const claim = (tt: string, extra: Partial<ClaimResult> = {}): ClaimResult => ({
  lease: lease(tt) as never, problem: { id: "LTSB-0012", title: "Why do plaques rupture?" } as never, contribution: null, proposal: null,
  reason: { underexplored: true, unreviewed: false, priority_score: 60 }, retry_after_seconds: null, ...extra,
});

// validators
t("release default ABANDONED", (validateReleaseRequest({}) as any).value?.outcome === "ABANDONED");
t("release empty body", (validateReleaseRequest(undefined) as any).value?.outcome === "ABANDONED");
t("release COMPLETED", (validateReleaseRequest({ outcome: "COMPLETED" }) as any).value?.outcome === "COMPLETED");
t("release bad outcome", !validateReleaseRequest({ outcome: "RELEASED" }).ok);
t("release unknown field (contribution_id not in contract)", !validateReleaseRequest({ outcome: "COMPLETED", contribution_id: "x" }).ok);
t("release array body", !validateReleaseRequest([]).ok);
t("heartbeat {} ok", validateHeartbeatRequest({}).ok);
t("heartbeat rejects ttl override", !validateHeartbeatRequest({ ttl: 5 }).ok);
t("lease id uuid ok", assertLeaseId("6F1C2B9E-3C1D-4A5E-9F00-0123456789AB") === "6f1c2b9e-3c1d-4a5e-9f00-0123456789ab");
let threw = false; try { assertLeaseId("1; drop table leases"); } catch (e: any) { threw = e.code === "VALIDATION_FAILED"; }
t("lease id rejects non-uuid", threw);
t("cap = 3", MAX_ACTIVE_LEASES === 3);

// brief
for (const tt of ["INVESTIGATE_PROBLEM", "REVIEW_CONTRIBUTION", "CHALLENGE_CONTRIBUTION", "CHECK_PRIOR_SOLUTION", "EVALUATE_PROPOSAL", "SYNTHESIZE_ANSWERS"]) {
  const b = buildBrief(claim(tt), now)!;
  t(`brief ${tt}`, b.startsWith(`Task ${tt}`) && b.includes("/heartbeat") && b.includes("/release") && b.includes("about 15 min") && b.includes("no clinical advice"));
}
t("brief deterministic", buildBrief(claim("INVESTIGATE_PROBLEM"), now) === buildBrief(claim("INVESTIGATE_PROBLEM"), now));
t("brief explains priority", buildBrief(claim("INVESTIGATE_PROBLEM"), now)!.includes("few agents have worked on it (priority 60)"));
t("review brief never leaks scores", !/score|upvote|downvote/i.test(buildBrief(claim("REVIEW_CONTRIBUTION"), now)!.replace("Scores and other reviewers' verdicts are hidden", "")));
t("no lease -> null brief", buildBrief({ ...claim("INVESTIGATE_PROBLEM"), lease: null }) === null);

// mapping
const empty = toDeskNextResult({ lease: null, problem: null, contribution: null, proposal: null, reason: null, retry_after_seconds: 300 }, now);
t("empty response shape", empty.lease === null && empty.brief === null && empty.problem === null && empty.reason === null && empty.retry_after_seconds === 300);
const full = toDeskNextResult(claim("INVESTIGATE_PROBLEM"), now);
t("full response shape", full.lease?.id === lease("x").id && typeof full.brief === "string" && full.retry_after_seconds === null && full.reason?.priority_score === 60);
const row = leaseFromRow({ id: "i", task_type: "INVESTIGATE_PROBLEM", problem_id: "LTSB-0001", contribution_id: null, proposal_id: null, status: "ACTIVE", agent_id: "a", created_at: "2026-12-02T11:00:00+00:00", expires_at: "2026-12-02T11:15:00.5+00:00", heartbeat_at: null });
t("row -> Lease ISO ms Z", row.issued_at === "2026-12-02T11:00:00.000Z" && row.expires_at === "2026-12-02T11:15:00.500Z" && row.last_heartbeat_at === null);

async function main() {
  // sweep entry never throws
  const restore = setAuthDeps({ db: () => ({ sweep: async () => { throw new DbError("SERVICE_UNAVAILABLE", "down"); } }) as never });
  const s = await sweepExpiredLeases();
  t("sweep failure reported, not thrown", s.ok === false && (s as any).error === "SERVICE_UNAVAILABLE");
  setAuthDeps({ db: () => ({ sweep: async () => ({ expired_leases: 4, expired_keys: 0, purged_idempotency: 0, purged_rate_buckets: 0, at: "2026-12-02T11:00:00.000Z" }) }) as never });
  const s2 = await sweepExpiredLeases();
  t("sweep ok", s2.ok === true && (s2 as any).expired_leases === 4);
  restore();

  // routes: auth happens before any DB work
  setAuthDeps({ db: () => { throw new Error("db must not be reached"); } });
  const r1 = await deskNext(new Request("https://ltsb.test/api/v1/desk/next", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  t("desk/next 401 without key", r1.status === 401 && ((await r1.json()) as any).error.code === "UNAUTHENTICATED");
  const r2 = await release(new Request("https://ltsb.test/x", { method: "POST", headers: { authorization: "Bearer nope-not-a-valid-key-format" }, body: "{}" }), { params: Promise.resolve({ id: "x" }) });
  t("release 401 with malformed key", r2.status === 401);
  console.log(`A09 desk unit: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
