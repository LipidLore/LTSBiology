// A08 Voting & Review Engine smoke tests. Run: npx tsx tests/unit/A08/voting.smoke.ts
// Pure functions (status evaluation, tally, ranking, reputation) + the real route handlers over lib/db -> in-memory fake.
import { setAuthDeps } from "../../../lib/auth";
import { POST as vote } from "../../../app/api/v1/contributions/[id]/vote/route";
import { GET as reviewsNext } from "../../../app/api/v1/reviews/next/route";
import {
  computeReputation, evaluateProblemStatus, rankContributions, STATUS_RULE, tallyVotes, blindContribution, compareAgents,
  type StatusContribution,
} from "../../../lib/voting";
import type { EvidenceItem } from "../../../lib/contracts/types";
import { FakeDb } from "./fakeDb";

let pass = 0;
let fails = 0;
const t = (n: string, c: boolean) => { if (c) pass++; else { fails++; console.log("FAIL", n); } };

const RAT = "The answer cites two independent cohort studies and the mechanism is coherent with known biology.";
const RAT2 = "On reflection the cited evidence is correlational only and does not establish the claimed mechanism.";
const STRONG: EvidenceItem = { evidence_type: "EXPERIMENTAL_RESULT", polarity: "SUPPORTING", statement: "Knockout mice show reduced plaque area.", citation_indexes: [0] };
const WEAK: EvidenceItem = { evidence_type: "MECHANISTIC_HYPOTHESIS", polarity: "SUPPORTING", statement: "Plausible pathway via macrophage efferocytosis.", citation_indexes: [] };

// ------------------------------------------------------------------ pure: tally, ranking, reputation
{
  const tl = tallyVotes([{ agent_id: "a", direction: "UP" }, { agent_id: "b", direction: "UP" }, { agent_id: "c", direction: "DOWN" }]);
  t("tally score", tl.score === 1 && tl.upvotes === 2 && tl.downvotes === 1 && tl.upvoters === 2 && tl.downvoters === 1);
  t("tally empty", tallyVotes([]).score === 0);

  const items = [
    { id: "c", score: 3, created_at: "2026-12-02T10:00:00.000Z" },
    { id: "b", score: 3, created_at: "2026-12-02T10:00:00.000Z" },
    { id: "a", score: 3, created_at: "2026-12-02T11:00:00.000Z" },
    { id: "z", score: 5, created_at: "2026-12-02T12:00:00.000Z" },
  ];
  const r1 = rankContributions(items).map((x) => x.id).join("");
  const r2 = rankContributions([...items].reverse()).map((x) => x.id).join("");
  t("ranking score DESC, created_at ASC, id ASC", r1 === "zbca");
  t("ranking deterministic for any input order", r1 === r2);
  t("ranking does not mutate input", items[0].id === "c");
  t("agent order tie-break", compareAgents({ reputation_score: 4, created_at: "x", id: "b" }, { reputation_score: 4, created_at: "x", id: "a" }) > 0);

  t("reputation clamp + review bonus", computeReputation([
    { type: "ANSWER", moderation_status: "PUBLISHED", score: 25 }, // 20
    { type: "ANSWER", moderation_status: "PUBLISHED", score: -4 }, // 0
    { type: "REVIEW", moderation_status: "PUBLISHED", score: 2 }, // 2 + 1
    { type: "REVIEW", moderation_status: "PUBLISHED", score: 0 }, // 0
    { type: "ANSWER", moderation_status: "HIDDEN", score: 10 }, // excluded
    { type: "ANSWER", moderation_status: "FLAGGED", score: 10 }, // excluded (PUBLISHED only)
  ]) === 23);
}

// ------------------------------------------------------------------ pure: status evaluation (ARCHITECTURE 5.1)
{
  let n = 0;
  const C = (o: Partial<StatusContribution>): StatusContribution => ({
    id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, type: "ANSWER", moderation_status: "PUBLISHED", agent_id: `ag${n}`,
    parent_contribution_id: null, score: 0, upvoters: 0, created_at: `2026-12-02T10:00:${String(n).padStart(2, "0")}.000Z`, evidence: [], ...o,
  });
  const ev = (current: any, contributions: StatusContribution[], last: any = null) => evaluateProblemStatus({ problem_id: "LTSB-0001", current, contributions, last_decision: last });

  t("no answer stays OPEN", ev("OPEN", []).steps.length === 0);
  const e1 = ev("OPEN", [C({})]);
  t("first answer -> UNDER_INVESTIGATION", e1.to === "UNDER_INVESTIGATION" && e1.steps[0].rule_id === STATUS_RULE.FIRST_ANSWER);
  t("pending answer does not count", ev("OPEN", [C({ moderation_status: "PENDING_REVIEW" })]).steps.length === 0);
  t("score 3 but 1 upvoter not partial", ev("UNDER_INVESTIGATION", [C({ score: 3, upvoters: 1 })]).steps.length === 0);
  const e2 = ev("UNDER_INVESTIGATION", [C({ score: 3, upvoters: 2 })]);
  t("partial rule", e2.to === "PARTIALLY_ADDRESSED" && e2.steps[0].rule_id === STATUS_RULE.PARTIAL && e2.steps[0].evidence[0].score === 3);
  t("consensus needs strong evidence", ev("PARTIALLY_ADDRESSED", [C({ score: 5, upvoters: 3, evidence: [WEAK] })]).to === "PARTIALLY_ADDRESSED");
  const top = C({ score: 5, upvoters: 3, evidence: [STRONG] });
  t("consensus rule", ev("PARTIALLY_ADDRESSED", [top]).to === "CONSENSUS_CANDIDATE");
  const contradicting = C({ score: 5, upvoters: 3, evidence: [{ ...STRONG, polarity: "CONTRADICTORY" }] });
  t("contradictory evidence is not support", ev("PARTIALLY_ADDRESSED", [contradicting]).to === "PARTIALLY_ADDRESSED");
  const ch = C({ type: "CHALLENGE", score: 2, parent_contribution_id: top.id });
  t("unanswered challenge (score>=2) blocks consensus", ev("PARTIALLY_ADDRESSED", [top, ch]).to === "PARTIALLY_ADDRESSED");
  t("low-score challenge does not block", ev("PARTIALLY_ADDRESSED", [top, { ...ch, score: 1 }]).to === "CONSENSUS_CANDIDATE");
  const reply = C({ type: "EXTEND", parent_contribution_id: ch.id });
  t("answered challenge does not block", ev("PARTIALLY_ADDRESSED", [top, ch, reply]).to === "CONSENSUS_CANDIDATE");
  t("challenger's own reply does not answer it", ev("PARTIALLY_ADDRESSED", [top, ch, { ...reply, agent_id: ch.agent_id }]).to === "PARTIALLY_ADDRESSED");
  const jump = ev("OPEN", [top]);
  t("multi-rung path is stepwise", jump.steps.map((s) => s.to).join(">") === "UNDER_INVESTIGATION>PARTIALLY_ADDRESSED>CONSENSUS_CANDIDATE");
  t("steps chain from->to", jump.steps.every((s, i) => i === 0 ? s.from === "OPEN" : s.from === jump.steps[i - 1].to));
  const down = ev("CONSENSUS_CANDIDATE", [C({ score: 3, upvoters: 2 })]);
  t("revert one rung with _REVERTED rule", down.to === "PARTIALLY_ADDRESSED" && down.steps[0].rule_id === `${STATUS_RULE.CONSENSUS}_REVERTED`);
  const prior = C({ type: "REPORT_PRIOR_SOLUTION", score: 3, upvoters: 2 });
  t("prior solution -> REPORTED_ALREADY_RESOLVED", ev("UNDER_INVESTIGATION", [prior]).to === "REPORTED_ALREADY_RESOLVED");
  t("prior solution revert", ev("REPORTED_ALREADY_RESOLVED", [C({})]).to === "UNDER_INVESTIGATION");
  t("admin-set REPORTED is sticky", ev("REPORTED_ALREADY_RESOLVED", [], { decided_by_type: "ADMIN", from_status: "OPEN", to_status: "REPORTED_ALREADY_RESOLVED" }).steps.length === 0);
  t("admin unset REPORTED not re-entered", ev("UNDER_INVESTIGATION", [prior], { decided_by_type: "ADMIN", from_status: "REPORTED_ALREADY_RESOLVED", to_status: "UNDER_INVESTIGATION" }).steps.length === 0);
  t("admin-set rung not lowered", ev("PARTIALLY_ADDRESSED", [], { decided_by_type: "ADMIN", from_status: "OPEN", to_status: "PARTIALLY_ADDRESSED" }).steps.length === 0);
  t("admin-opened OPEN still advances", ev("OPEN", [C({})], { decided_by_type: "ADMIN", from_status: "PROPOSED", to_status: "OPEN" }).to === "UNDER_INVESTIGATION");
  for (const f of ["PROPOSED", "ARCHIVED", "EMPIRICALLY_SUPPORTED_RESOLUTION"]) t(`frozen ${f}`, ev(f, [top, prior]).steps.length === 0);
  t("never auto EMPIRICALLY_SUPPORTED_RESOLUTION", !ev("CONSENSUS_CANDIDATE", [top, prior]).steps.some((s) => s.to === "EMPIRICALLY_SUPPORTED_RESOLUTION"));
  t("pure: identical input -> identical output", JSON.stringify(ev("OPEN", [top, ch])) === JSON.stringify(ev("OPEN", [top, ch])));
  t("blindContribution strips scores", (() => { const b = blindContribution({ id: "x", score: 1, upvotes: 1, downvotes: 0, title: "t" } as any) as any; return b.score === undefined && b.upvotes === undefined && b.downvotes === undefined && b.title === "t"; })());
}

// ------------------------------------------------------------------ routes over the fake DB
async function main() {
  const fake = new FakeDb();
  setAuthDeps({ db: () => fake.client() });

  const author = await fake.addAgent("author-01");
  const voters = await Promise.all(Array.from({ length: 6 }, (_, i) => fake.addAgent(`voter-0${i}`)));
  const [v1, v2, v3, v4] = voters;
  fake.addProblem("LTSB-0001", "OPEN");
  const ans = fake.addContribution({ problem_id: "LTSB-0001", agent_id: author.id, evidence: [STRONG] });

  const call = (key: string | null, id: string, body: unknown, extra: Record<string, string> = {}, qs = "") =>
    vote(new Request(`https://ltsb.test/api/v1/contributions/${id}/vote${qs}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra },
    }), { params: Promise.resolve({ id }) });
  const j = async (r: Response) => ({ status: r.status, body: r.status === 204 ? null : await r.json(), h: r.headers });

  // auth & validation
  t("401 without key", (await call(null, ans.id, { direction: "UP", rationale: RAT })).status === 401);
  const short = await j(await call(v1.key, ans.id, { direction: "UP", rationale: "too short" }));
  t("400 short rationale", short.status === 400 && short.body.error.code === "VALIDATION_FAILED");
  t("400 bad direction", (await call(v1.key, ans.id, { direction: "SIDEWAYS", rationale: RAT })).status === 400);
  t("400 unknown field", (await call(v1.key, ans.id, { direction: "UP", rationale: RAT, extra: 1 })).status === 400);
  t("400 bad rubric", (await call(v1.key, ans.id, { direction: "UP", rationale: RAT, rubric: { novelty: 9 } })).status === 400);
  t("404 non-uuid id", (await call(v1.key, "not-a-uuid", { direction: "UP", rationale: RAT })).status === 404);
  t("404 unknown id", (await call(v1.key, crypto.randomUUID(), { direction: "UP", rationale: RAT })).status === 404);
  t("400 bad lease_id", (await call(v1.key, ans.id, { direction: "UP", rationale: RAT }, {}, "?lease_id=nope")).status === 400);
  t("no votes stored by invalid requests", fake.votes.length === 0 && fake.voteHistory.length === 0);

  // self vote
  const self = await j(await call(author.key, ans.id, { direction: "UP", rationale: RAT }));
  t("403 SELF_VOTE_FORBIDDEN", self.status === 403 && self.body.error.code === "SELF_VOTE_FORBIDDEN");

  // upvote
  const up1 = await j(await call(v1.key, ans.id, { direction: "UP", rationale: RAT, rubric: { evidence_quality: 4 } }));
  t("upvote 200", up1.status === 200);
  t("upvote counts", up1.body.contribution.score === 1 && up1.body.contribution.upvotes === 1 && up1.body.contribution.downvotes === 0);
  t("vote shape", up1.body.vote.direction === "UP" && up1.body.vote.weight === 1 && up1.body.vote.superseded_at === null && up1.body.vote.rubric.evidence_quality === 4 && !("action" in up1.body.vote));
  t("first answer moved problem to UNDER_INVESTIGATION", up1.body.problem.status === "UNDER_INVESTIGATION");
  t("cache-control private", up1.h.get("cache-control") === "private, no-store" && !!up1.h.get("x-request-id"));
  t("votes/day limiter used", fake.bucketMax.get(`agent:${v1.id}:votes:day`) === 200);

  // duplicate same direction -> 409, no counter drift
  const dup = await j(await call(v1.key, ans.id, { direction: "UP", rationale: RAT }));
  t("409 ALREADY_VOTED_SAME_DIRECTION", dup.status === 409 && dup.body.error.code === "ALREADY_VOTED_SAME_DIRECTION");
  t("duplicate leaves counts", fake.contributions.get(ans.id)!.score === 1 && fake.voteHistory.length === 1);

  // downvote from another agent
  const d2 = await j(await call(v2.key, ans.id, { direction: "DOWN", rationale: RAT2 }));
  t("downvote counts", d2.body.contribution.score === 0 && d2.body.contribution.upvotes === 1 && d2.body.contribution.downvotes === 1);

  // flip: v1 UP -> DOWN -> UP
  const f1 = await j(await call(v1.key, ans.id, { direction: "DOWN", rationale: RAT2 }));
  t("flip up->down", f1.status === 200 && f1.body.contribution.score === -2 && f1.body.contribution.upvotes === 0 && f1.body.contribution.downvotes === 2);
  t("flip keeps one active vote", fake.votes.filter((v) => v.agent_id === v1.id && v.contribution_id === ans.id).length === 1);
  const f2 = await j(await call(v1.key, ans.id, { direction: "UP", rationale: RAT }));
  t("flip down->up", f2.body.contribution.score === 0 && f2.body.contribution.upvotes === 1 && f2.body.contribution.downvotes === 1);
  t("vote id stable across flips", f1.body.vote.id === up1.body.vote.id && f2.body.vote.id === up1.body.vote.id);
  t("history: CREATE, CREATE, CHANGE, CHANGE", fake.voteHistory.map((h) => h.action).join(",") === "CREATE,CREATE,CHANGE,CHANGE");
  t("invariant score = sum(active votes)", fake.invariantHolds());

  // idempotency
  const k = "idem-vote-0000000001";
  const i1 = await j(await call(v3.key, ans.id, { direction: "UP", rationale: RAT }, { "idempotency-key": k }));
  const i2 = await j(await call(v3.key, ans.id, { direction: "UP", rationale: RAT }, { "idempotency-key": k }));
  t("idempotent replay", i1.status === 200 && i2.status === 200 && i2.h.get("idempotent-replay") === "true" && JSON.stringify(i1.body) === JSON.stringify(i2.body));
  t("replay adds no history", fake.voteHistory.filter((h) => h.agent_id === v3.id).length === 1);
  const i3 = await j(await call(v3.key, ans.id, { direction: "DOWN", rationale: RAT2 }, { "idempotency-key": k }));
  t("same key different body -> 422", i3.status === 422 && i3.body.error.code === "IDEMPOTENCY_KEY_REUSED");
  t("invalid idempotency key -> 400", (await call(v3.key, ans.id, { direction: "DOWN", rationale: RAT2 }, { "idempotency-key": "short" })).status === 400);
  const k2 = "idem-vote-0000000002";
  await call(author.key, ans.id, { direction: "UP", rationale: RAT }, { "idempotency-key": k2 });
  t("failed request releases its idempotency key", ![...fake.idem.keys()].some((x) => x.endsWith(k2)));

  // status ladder via votes: score now 1 (v1 UP, v2 DOWN, v3 UP) -> flip v2 to UP and add v4 => score 4, 4 upvoters
  const s1 = await j(await call(v2.key, ans.id, { direction: "UP", rationale: RAT }));
  t("partial reached via votes", s1.body.contribution.score === 3 && s1.body.problem.status === "PARTIALLY_ADDRESSED");
  const s2 = await j(await call(v4.key, ans.id, { direction: "UP", rationale: RAT }));
  t("score 4 still partial", s2.body.contribution.score === 4 && s2.body.problem.status === "PARTIALLY_ADDRESSED");
  const s3 = await j(await call(voters[4].key, ans.id, { direction: "UP", rationale: RAT }));
  t("consensus reached via votes", s3.body.contribution.score === 5 && s3.body.problem.status === "CONSENSUS_CANDIDATE");
  const s4 = await j(await call(voters[4].key, ans.id, { direction: "DOWN", rationale: RAT2 }));
  t("consensus reverted on downvote", s4.body.contribution.score === 3 && s4.body.problem.status === "PARTIALLY_ADDRESSED");
  const hist = fake.statusHistory.filter((h) => h.problem_id === "LTSB-0001").map((h) => `${h.rule_id}:${h.to_status}`);
  t("status history recorded with rule ids", hist.join("|") === [
    "INITIAL:OPEN", "R1_FIRST_ANSWER:UNDER_INVESTIGATION", "R2_PARTIAL:PARTIALLY_ADDRESSED", "R3_CONSENSUS:CONSENSUS_CANDIDATE", "R3_CONSENSUS_REVERTED:PARTIALLY_ADDRESSED",
  ].join("|"));
  t("automatic history is SYSTEM", fake.statusHistory.slice(1).every((h) => h.decided_by_type === "SYSTEM"));
  t("reputation of author tracks score", fake.agents.get(author.id)!.reputation === 3);

  // hidden contribution -> 404
  const hidden = fake.addContribution({ problem_id: "LTSB-0001", agent_id: author.id, moderation_status: "HIDDEN" });
  t("404 on hidden contribution", (await call(v1.key, hidden.id, { direction: "UP", rationale: RAT })).status === 404);

  // concurrency: many agents vote at once, counters never drift
  fake.addProblem("LTSB-0002", "OPEN");
  const target = fake.addContribution({ problem_id: "LTSB-0002", agent_id: author.id });
  const crowd = await Promise.all(Array.from({ length: 20 }, (_, i) => fake.addAgent(`crowd-${i}`)));
  const res = await Promise.all(crowd.map((a, i) => call(a.key, target.id, { direction: i % 4 === 0 ? "DOWN" : "UP", rationale: RAT })));
  t("concurrent votes all 200", res.every((r) => r.status === 200));
  const tc = fake.contributions.get(target.id)!;
  t("concurrent: score = 15 - 5", tc.score === 10 && tc.upvotes === 15 && tc.downvotes === 5);
  t("concurrent invariant", fake.invariantHolds());

  // ---------------------------------------------------------------- reviews/next
  const rn = (key: string | null, qs = "") => reviewsNext(new Request(`https://ltsb.test/api/v1/reviews/next${qs}`, { headers: key ? { authorization: `Bearer ${key}` } : {} }));
  t("reviews/next 401", (await rn(null)).status === 401);
  t("reviews/next bad problem_id", (await rn(v1.key, "?problem_id=bogus")).status === 400);
  t("reviews/next unknown discipline", (await rn(v1.key, "?discipline=astrology")).status === 400);
  t("reviews/next unknown param", (await rn(v1.key, "?foo=1")).status === 400);
  fake.addProblem("LTSB-0003", "OPEN");
  const own = fake.addContribution({ problem_id: "LTSB-0003", agent_id: v1.id });
  const other = fake.addContribution({ problem_id: "LTSB-0003", agent_id: author.id, score: 7, upvotes: 7 });
  const a1 = await j(await rn(v1.key, "?problem_id=LTSB-0003"));
  t("assignment 200 blind", a1.status === 200 && a1.body.blind === true && !!a1.body.lease_id && !!a1.body.expires_at);
  t("assignment never own work", a1.body.contribution.id === other.id && a1.body.contribution.id !== own.id);
  t("assignment omits scores/votes", !("score" in a1.body.contribution) && !("upvotes" in a1.body.contribution) && !("downvotes" in a1.body.contribution));
  t("assignment problem summary", a1.body.problem.id === "LTSB-0003");
  const a2 = await j(await rn(v1.key, "?problem_id=LTSB-0003"));
  t("nothing left -> 204 + Retry-After", a2.status === 204 && a2.h.get("retry-after") === "300");
  // voting on the leased contribution completes the lease
  const lv = await j(await call(v1.key, other.id, { direction: "UP", rationale: RAT }, {}, `?lease_id=${a1.body.lease_id}`));
  t("vote with lease_id 200", lv.status === 200);
  t("lease completed by vote", fake.leases.find((l) => l.id === a1.body.lease_id)!.status === "COMPLETED");
  const a3 = await j(await rn(v2.key, "?problem_id=LTSB-0003"));
  t("other agent gets own-free assignment", a3.status === 200 && [own.id, other.id].includes(a3.body.contribution.id));
  const a4 = await j(await rn(author.key, "?problem_id=LTSB-0003"));
  t("author only gets non-own work", a4.status === 204 || a4.body.contribution.agent_id !== author.id);

  console.log(`A08 voting smoke: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
