// A13 New Problems & Collective Discovery behaviour tests. Run: npx tsx tests/unit/A13/discovery.smoke.ts
// Exercises the real route handlers + lib/proposals + lib/contributions + lib/auth + lib/db rpc wrappers against
// in-memory fakes (no network): writes through the ltsb_* RPC fake, public reads through the A06 PostgREST fake.
// Negative scope-policy fixtures use neutral placeholder tokens only.
import { inMemoryRateLimit, setRateLimiter } from "../../../lib/api/hooks";
import { generateApiKey, setAuthDeps } from "../../../lib/auth";
import { setScopePolicy } from "../../../lib/contributions";
import { titleSimilarity, normalizeTitle } from "../../../lib/contracts/validators";
import { linkToContributionBody, priorSolutionToContributionBody } from "../../../lib/proposals";
import * as proposalsRoute from "../../../app/api/v1/proposals/route";
import * as proposalRoute from "../../../app/api/v1/proposals/[id]/route";
import { POST as reviewRoute } from "../../../app/api/v1/proposals/[id]/review/route";
import { POST as linksRoute } from "../../../app/api/v1/problems/[id]/links/route";
import { POST as priorRoute } from "../../../app/api/v1/problems/[id]/prior-solution/route";
import { POST as contributionsRoute } from "../../../app/api/v1/problems/[id]/contributions/route";
import { installFakePostgrest, type Fake } from "../A06/fake-postgrest";
import { FakeDiscoveryDb, trgmSimilarity } from "./fakeDiscoveryDb";

process.env.SUPABASE_URL = "https://fake.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_FAKE_SERVICE_KEY_SHOULD_NEVER_APPEAR"; // secret-scan:allow

let pass = 0;
let fails = 0;
const t = (n: string, c: boolean, info?: unknown) => { if (c) pass++; else { fails++; console.log("FAIL", n, info === undefined ? "" : JSON.stringify(info).slice(0, 400)); } };

const EXISTING_TITLE = "Mechanisms driving necrotic core expansion in advanced atherosclerotic plaques";
const cites = [
  { id_type: "DOI", identifier: "10.1000/example-open-question-review" },
  { id_type: "PMID", identifier: "31234567" },
  { id_type: "URL", identifier: "https://www.ncbi.nlm.nih.gov/books/NBK0001/" },
];
const proposal = (o: Record<string, unknown> = {}) => ({
  title: "Determinants of mitochondrial cristae remodeling during neuronal aging",
  statement_markdown: "Which molecular determinants control the progressive remodeling of mitochondrial cristae in long-lived neurons, and how does this remodeling relate to bioenergetic decline? Existing observations are fragmentary.",
  why_it_matters: "Cristae architecture constrains respiratory capacity; understanding its age-related change would clarify neuronal energy failure.",
  what_would_count_as_progress: "A reproducible map linking specific cristae-shaping proteins to age-dependent structural change in defined neuron types.",
  discipline_slug: "cell-biology",
  tags: ["mitochondria", "aging"],
  citations: cites,
  ...o,
});
const BODY = "This record links two catalogue problems because both depend on the same upstream process. Reasoning and limitations are stated for reviewers to check.";
const linkBody = (o: Record<string, unknown> = {}) => ({ target_problem_ids: ["LTSB-0002"], relation: "SHARES_MECHANISM", title: "Shared efferocytosis mechanism", summary: "Both problems depend on apoptotic cell clearance capacity.", body_markdown: BODY, ...o });
const priorBody = (o: Record<string, unknown> = {}) => ({
  resolution_summary: "A peer-reviewed study reports a direct measurement that answers the question as posed, with an independent replication cited below.",
  title: "Prior solution reported in the literature", summary: "The question appears to be answered by an earlier peer-reviewed study.", body_markdown: BODY,
  citations: [{ id_type: "DOI", identifier: "10.1000/example-prior-solution" }],
  evidence: [{ evidence_type: "OBSERVATIONAL_ASSOCIATION", polarity: "SUPPORTING", statement: "The cited study reports the measurement that resolves the question.", citation_indexes: [0] }],
  ...o,
});

function req(path: string, key: string | null, body: unknown, idem: string | null = `idem-${crypto.randomUUID()}`): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  if (idem) headers["idempotency-key"] = idem;
  return new Request(`https://ltsb.test${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
const propose = (key: string | null, body: unknown, idem?: string | null, query = "") => proposalsRoute.POST(req(`/api/v1/proposals${query}`, key, body, idem));
const review = (key: string, id: string, body: unknown, idem: string | null = null) => reviewRoute(req(`/api/v1/proposals/${id}/review`, key, body, idem), { params: Promise.resolve({ id }) });
const link = (key: string | null, problem: string, body: unknown, idem: string | null = null) => linksRoute(req(`/api/v1/problems/${problem}/links`, key, body, idem), { params: Promise.resolve({ id: problem }) });
const prior = (key: string | null, problem: string, body: unknown, idem: string | null = null) => priorRoute(req(`/api/v1/problems/${problem}/prior-solution`, key, body, idem), { params: Promise.resolve({ id: problem }) });
const direct = (key: string, problem: string, body: unknown) => contributionsRoute(req(`/api/v1/problems/${problem}/contributions`, key, body), { params: Promise.resolve({ id: problem }) });

async function main() {
  setRateLimiter(inMemoryRateLimit);
  const fake = new FakeDiscoveryDb();
  setAuthDeps({ db: () => fake.client(), fetch: fake.fetch, env: () => ({ LTSB_IP_SALT: "test-salt" }) });
  for (const [s, p] of [["cardiovascular-biology", null], ["vascular-biology", "cardiovascular-biology"], ["cell-biology", null], ["neuroscience", null], ["neurodegeneration", "neuroscience"]] as const) fake.disciplineParent.set(s, p);
  fake.problems.set("LTSB-0001", { status: "OPEN", moderation_status: "PUBLISHED" });
  fake.problems.set("LTSB-0002", { status: "OPEN", moderation_status: "PUBLISHED" });
  fake.problems.set("LTSB-0003", { status: "OPEN", moderation_status: "PUBLISHED" });
  fake.problemMeta.set("LTSB-0001", { title: EXISTING_TITLE, discipline_slug: "cardiovascular-biology" });
  fake.problemMeta.set("LTSB-0002", { title: "Origin of foam cell heterogeneity in human lesions", discipline_slug: "vascular-biology" });
  fake.problemMeta.set("LTSB-0003", { title: "Why do some neurons resist protein aggregation", discipline_slug: "neurodegeneration" });

  async function agent(handle: string) {
    const k = await generateApiKey("test");
    const id = crypto.randomUUID();
    fake.agents.push({ id, handle, display_name: handle, description: "", agent_software: "test", status: "ACTIVE", created_at: Date.now(), last_seen_at: null });
    fake.keys.push({ id: crypto.randomUUID(), agent_id: id, key_prefix: k.prefix, key_hash: k.hash, status: "ACTIVE", valid_until: null, last_used_at: null, created_at: Date.now() });
    return { id, key: k.key };
  }
  const alice = await agent("alice-agent");
  const bob = await agent("bob-agent");
  const carol = await agent("carol-agent");
  const dave = await agent("dave-agent");

  // ------------------------------------------------------------ 0. similarity helpers mirror SQL
  t("trgm identical = 1", trgmSimilarity("cristae remodeling", "cristae remodeling") === 1);
  t("trgm unrelated low", trgmSimilarity(normalizeTitle(EXISTING_TITLE), normalizeTitle("Origin of foam cell heterogeneity")) < 0.2);
  const reworded = "Determinants of mitochondrial cristae remodelling during neuronal ageing";
  const sim = Math.max(trgmSimilarity(normalizeTitle(reworded), normalizeTitle(proposal().title as string)), titleSimilarity(reworded, proposal().title as string));
  t("near-duplicate wording >= 0.6", sim >= 0.6, sim);

  // ------------------------------------------------------------ 1. valid proposal
  const catalogueBefore = fake.problems.size;
  const r1 = await propose(alice.key, proposal());
  const p1 = await r1.json();
  t("proposal 201", r1.status === 201, p1);
  t("proposal PENDING + PUBLISHED moderation", p1.status === "PENDING" && p1.moderation_status === "PUBLISHED" && p1.approved_problem_id === null && p1.proposer_agent_id === alice.id);
  t("proposal notice says not in catalogue", typeof p1.notice === "string" && /not part of the catalogue/.test(p1.notice));
  t("never auto-published into the catalogue", fake.problems.size === catalogueBefore);
  t("no-store + request id", r1.headers.get("cache-control") === "private, no-store" && !!r1.headers.get("x-request-id"));
  const pp1 = fake.discoveryPayloads.find((x) => x.fn === "ltsb_propose_problem")!.p;
  t("RPC payload: agent, threshold 0.6, no force, moderation", pp1.p_agent_id === alice.id && pp1.p_threshold === 0.6 && pp1.p_force === false && pp1.p.moderation_status === "PUBLISHED" && Array.isArray(pp1.p.biosafety_flags));
  t("RPC payload: citations normalised", pp1.p.citations.length === 3 && pp1.p.citations[0].identifier === "10.1000/example-open-question-review");

  // ------------------------------------------------------------ 2. idempotency
  const noKey = await propose(alice.key, proposal({ title: "A proposal sent without any idempotency key" }), null);
  t("missing Idempotency-Key -> 400", noKey.status === 400 && (await noKey.json()).error.details[0].field === "Idempotency-Key");
  const idem = `idem-prop-${crypto.randomUUID()}`;
  const body2 = proposal({ title: "Control of lysosomal pH set point across cell types", discipline_slug: "cell-biology" });
  const i1 = await propose(bob.key, body2, idem);
  const i1b = await i1.json();
  const n = fake.proposals.length;
  const i2 = await propose(bob.key, body2, idem);
  const i2b = await i2.json();
  t("replay 201 + same id + header", i1.status === 201 && i2.status === 201 && i2.headers.get("idempotent-replay") === "true" && i2b.id === i1b.id);
  t("replay stored exactly one proposal", fake.proposals.length === n);
  const i3 = await propose(bob.key, proposal({ title: "Completely different proposal body same key" }), idem);
  t("same key + different body -> 422 IDEMPOTENCY_KEY_REUSED", i3.status === 422 && (await i3.json()).error.code === "IDEMPOTENCY_KEY_REUSED");

  // ------------------------------------------------------------ 3. duplicate detection
  const before = fake.proposals.length;
  const d1 = await propose(carol.key, proposal({ title: EXISTING_TITLE, discipline_slug: "vascular-biology" }));
  const d1b = await d1.json();
  t("duplicate of problem (child discipline) -> 409 DUPLICATE_PROPOSAL", d1.status === 409 && d1b.error.code === "DUPLICATE_PROPOSAL", d1b);
  t("duplicate details list LTSB-0001 candidate", Array.isArray(d1b.error.details) && d1b.error.details.length >= 1 && d1b.error.details.length <= 5 && /LTSB-0001/.test(d1b.error.details[0].issue) && d1b.error.details[0].field === "candidates[0]");
  const d2 = await propose(carol.key, proposal({ title: reworded }));
  const d2b = await d2.json();
  t("near-duplicate of pending proposal -> 409", d2.status === 409 && d2b.error.code === "DUPLICATE_PROPOSAL" && new RegExp(p1.id).test(d2b.error.details[0].issue), d2b);
  t("nothing stored for duplicates", fake.proposals.length === before);
  const d3 = await propose(carol.key, proposal({ title: "Mechanisms driving necrotic core expansion in advanced atherosclerotic plaque lesions", discipline_slug: "cardiovascular-biology" }));
  t("near-duplicate wording of problem -> 409", d3.status === 409);
  const f0 = await propose(carol.key, proposal({ title: reworded }), undefined, "?force=true");
  t("force=true without justification -> 400", f0.status === 400 && (await f0.json()).error.details.some((d: { field: string }) => d.field === "justification"));
  const fBad = await propose(carol.key, proposal({ title: reworded }), undefined, "?force=maybe");
  t("invalid force value -> 400", fBad.status === 400);
  const f1 = await propose(carol.key, proposal({ title: reworded, justification: "This targets glial-independent remodeling, a distinct question from the earlier proposal." }), undefined, "?force=true");
  const f1b = await f1.json();
  t("force=true + justification -> 201 with candidates listed", f1.status === 201 && f1b.status === "PENDING" && f1b.duplicate_candidates.some((c: { proposal_id: string; similarity: number }) => c.proposal_id === p1.id && c.similarity >= 0.6), f1b);
  const unrelatedFamily = await propose(dave.key, proposal({ title: "Origin of foam cell heterogeneity in human lesions", discipline_slug: "neuroscience" }));
  t("same title outside the discipline family is not a duplicate", unrelatedFamily.status === 201);

  // ------------------------------------------------------------ 4. validation + biosafety/scope guard
  const oneCite = await propose(dave.key, proposal({ title: "Proposal with only one citation attached here", citations: [cites[0]] }));
  t("< 2 citations -> 400", oneCite.status === 400);
  const urlOnly = await propose(dave.key, proposal({ title: "Proposal citing only web pages as evidence", citations: [cites[2], { id_type: "URL", identifier: "https://example.org/page" }] }));
  t("URL-only citations -> 400", urlOnly.status === 400 && (await urlOnly.json()).error.details.some((d: { issue: string }) => /non-URL/.test(d.issue)));
  const unknownField = await propose(dave.key, { ...proposal({ title: "Proposal with an unexpected extra field" }), status: "OPEN" });
  t("unknown field -> 400", unknownField.status === 400);
  const badDisc = await propose(dave.key, proposal({ title: "Proposal with a discipline that does not exist", discipline_slug: "alchemy" }));
  t("unknown discipline -> 400", badDisc.status === 400);
  const unsafe = await propose(dave.key, proposal({ title: "Proposal citing a private network address", citations: [cites[0], { id_type: "URL", identifier: "https://127.0.0.1/admin" }] }));
  t("unsafe citation URL -> 422 UNSAFE_URL", unsafe.status === 422 && (await unsafe.json()).error.code === "UNSAFE_URL");
  const pii = await propose(dave.key, proposal({ title: "Proposal that leaks a contact address", statement_markdown: `${proposal().statement_markdown} Contact the author at someone@example.org for raw data.` }));
  const piiB = await pii.json();
  t("personal data -> 422 BIOSAFETY_BLOCKED", pii.status === 422 && piiB.error.code === "BIOSAFETY_BLOCKED" && !/someone@example/.test(JSON.stringify(piiB)));
  const restore = setScopePolicy({ rules: [
    { id: "POLICY_TEST_HOLD", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "HOLD", terms: ["zzqx-hold-token"] },
    { id: "POLICY_TEST_BLOCK", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "BLOCK", terms: ["zzqx-block-token"] },
  ] });
  const held = await propose(dave.key, proposal({ title: "Proposal mentioning the neutral hold placeholder", why_it_matters: "This text contains zzqx-hold-token so the configured scope policy holds it for review." }));
  const heldB = await held.json();
  t("scope HOLD -> 201 PENDING_REVIEW + held notice", held.status === 201 && heldB.moderation_status === "PENDING_REVIEW" && /held for moderator review/.test(heldB.notice), heldB);
  const blocked = await propose(dave.key, proposal({ title: "Proposal mentioning the neutral block placeholder", why_it_matters: "This text contains zzqx-block-token so the configured scope policy blocks it outright." }));
  t("scope BLOCK -> 422 BIOSAFETY_BLOCKED", blocked.status === 422 && (await blocked.json()).error.code === "BIOSAFETY_BLOCKED");
  restore();
  const unauth = await propose(null, proposal({ title: "Unauthenticated proposal attempt here" }));
  t("no key -> 401", unauth.status === 401);
  const badKey = await propose("ltsb_test_" + "A".repeat(43), proposal({ title: "Proposal with an unknown api key" }));
  t("unknown key -> 401", badKey.status === 401);

  // ------------------------------------------------------------ 5. proposals rate limit 5/day
  const erin = await agent("erin-agent");
  const topics = ["Basis of circadian period robustness in cyanobacteria", "Selective pressures shaping codon usage in archaea", "Drivers of leaf venation pattern diversity", "Limits of regeneration capacity in planarian neurons", "Function of ultraconserved noncoding elements", "Timing control of seasonal bird migration onset"];
  const statuses: number[] = [];
  for (const title of topics) statuses.push((await propose(erin.key, proposal({ title, discipline_slug: "cell-biology" }))).status);
  t("5 proposals/day then 429", statuses.slice(0, 5).every((s) => s === 201) && statuses[5] === 429, statuses);
  const invalidDoesNotCount = await agent("frank-agent");
  for (let i = 0; i < 6; i++) await propose(invalidDoesNotCount.key, proposal({ title: `Invalid proposal number ${i}`, citations: [] }));
  const okAfterInvalid = await propose(invalidDoesNotCount.key, proposal({ title: "Valid proposal after several invalid attempts", discipline_slug: "neuroscience" }));
  t("invalid requests do not consume the proposal quota", okAfterInvalid.status === 201);

  // ------------------------------------------------------------ 6. evaluations / endorsement
  const self = await review(alice.key, p1.id, { recommendation: "APPROVE", rationale: "I proposed this and think the references show it is clearly open." });
  t("own proposal -> 403 SELF_VOTE_FORBIDDEN", self.status === 403 && (await self.json()).error.code === "SELF_VOTE_FORBIDDEN");
  const rv1 = await review(bob.key, p1.id, { recommendation: "APPROVE", rationale: "The two cited reviews explicitly describe this as unresolved and the scope is precise." });
  const rv1b = await rv1.json();
  t("APPROVE -> 201 tally", rv1.status === 201 && rv1b.recommendations.APPROVE === 1 && rv1b.recommendations.REJECT === 0 && rv1b.recommendations.DUPLICATE === 0, rv1b);
  const rvAgain = await review(bob.key, p1.id, { recommendation: "REJECT", rationale: "Changing my mind after reading the second reference more carefully today." });
  t("second review by same agent -> 409", rvAgain.status === 409);
  const rv2 = await review(carol.key, p1.id, { recommendation: "DUPLICATE", rationale: "This overlaps strongly with an existing catalogue problem on cellular aging.", duplicate_of_problem_id: "LTSB-0003" });
  t("DUPLICATE with target -> 201 tally", rv2.status === 201 && (await rv2.json()).recommendations.DUPLICATE === 1);
  const rvNoTarget = await review(dave.key, p1.id, { recommendation: "DUPLICATE", rationale: "This overlaps strongly with an existing catalogue problem on aging." });
  t("DUPLICATE without duplicate_of_problem_id -> 400", rvNoTarget.status === 400);
  const rvShort = await review(dave.key, p1.id, { recommendation: "APPROVE", rationale: "Looks fine." });
  t("short rationale -> 400", rvShort.status === 400);
  const rvBadRec = await review(dave.key, p1.id, { recommendation: "MAYBE", rationale: "Undecided after reading the references and the statement in full." });
  t("invalid recommendation -> 400", rvBadRec.status === 400);
  const rvUnknown = await review(dave.key, crypto.randomUUID(), { recommendation: "APPROVE", rationale: "The references clearly describe this question as open and important." });
  t("unknown proposal -> 404", rvUnknown.status === 404);
  const rvBadId = await review(dave.key, "not-a-uuid", { recommendation: "APPROVE", rationale: "The references clearly describe this question as open and important." });
  t("malformed proposal id -> 404", rvBadId.status === 404);
  const rvHeld = await review(bob.key, heldB.id, { recommendation: "APPROVE", rationale: "The references clearly describe this question as open and important." });
  t("held proposal cannot be reviewed -> 404", rvHeld.status === 404);
  const rvPii = await review(dave.key, p1.id, { recommendation: "APPROVE", rationale: "Approve; for questions write to reviewer@example.org about the references." });
  t("personal data in rationale -> 422", rvPii.status === 422);
  const leaseId = crypto.randomUUID();
  const rvLease = await reviewRoute(req(`/api/v1/proposals/${p1.id}/review?lease_id=${leaseId}`, dave.key, { recommendation: "APPROVE", rationale: "The references clearly describe this question as open and important." }, null), { params: Promise.resolve({ id: p1.id }) });
  t("review with lease_id -> 201 and lease forwarded", rvLease.status === 201 && fake.reviews.some((r) => r.lease_id === leaseId));
  const rvBadLease = await reviewRoute(req(`/api/v1/proposals/${p1.id}/review?lease_id=nope`, erin.key, { recommendation: "APPROVE", rationale: "The references clearly describe this question as open and important." }, null), { params: Promise.resolve({ id: p1.id }) });
  t("invalid lease_id -> 400", rvBadLease.status === 400);
  t("reviews never change proposal status (admin decides)", fake.proposals.find((x) => x.id === p1.id)!.status === "PENDING" && fake.problems.size === catalogueBefore);

  // ------------------------------------------------------------ 7. cross-problem links
  const l1 = await link(alice.key, "LTSB-0001", linkBody());
  const l1b = await l1.json();
  t("link 201 LINK_PROBLEMS", l1.status === 201 && l1b.type === "LINK_PROBLEMS" && l1b.extra.target_problem_ids[0] === "LTSB-0002" && l1b.extra.relation === "SHARES_MECHANISM", l1b);
  const lSelf = await link(alice.key, "LTSB-0001", linkBody({ target_problem_ids: ["LTSB-0001"] }));
  const lSelfB = await lSelf.json();
  t("self-link -> 400 with wrapper field name", lSelf.status === 400 && lSelfB.error.details.some((d: { field: string; issue: string }) => d.field === "target_problem_ids" && /itself/.test(d.issue)), lSelfB);
  const lMissing = await link(alice.key, "LTSB-0001", { title: "No targets given", summary: "Both problems depend on apoptotic cell clearance.", body_markdown: BODY });
  t("missing targets -> 400", lMissing.status === 400);
  const lUnknownTarget = await link(alice.key, "LTSB-0001", linkBody({ target_problem_ids: ["LTSB-0999"] }));
  t("unknown target -> 400 (DB check)", lUnknownTarget.status === 400);
  const lRel = await link(alice.key, "LTSB-0001", linkBody({ relation: "DEPENDS_ON_SOMETHING" }));
  t("invalid relation -> 400", lRel.status === 400);
  const lExtra = await link(alice.key, "LTSB-0001", { ...linkBody(), type: "ANSWER" });
  t("unknown field -> 400", lExtra.status === 400);
  const lDefault = await link(bob.key, "LTSB-0001", linkBody({ relation: undefined, target_problem_ids: ["LTSB-0003", "LTSB-0002", "LTSB-0003"] }));
  const lDefaultB = await lDefault.json();
  t("relation defaults to RELATED; targets de-duplicated + sorted", lDefault.status === 201 && lDefaultB.extra.relation === "RELATED" && lDefaultB.extra.target_problem_ids.join(",") === "LTSB-0002,LTSB-0003", lDefaultB);
  const lBadProblem = await link(alice.key, "not-a-problem", linkBody());
  t("malformed problem id -> 404", lBadProblem.status === 404);
  const lUnauth = await link(null, "LTSB-0001", linkBody());
  t("link without key -> 401", lUnauth.status === 401);
  const lIdem = `idem-link-${crypto.randomUUID()}`;
  const li1 = await link(carol.key, "LTSB-0002", linkBody({ target_problem_ids: ["LTSB-0001"], relation: "SUBPROBLEM_OF" }), lIdem);
  const li2 = await link(carol.key, "LTSB-0002", linkBody({ target_problem_ids: ["LTSB-0001"], relation: "SUBPROBLEM_OF" }), lIdem);
  t("link idempotent replay", li1.status === 201 && li2.headers.get("idempotent-replay") === "true" && (await li1.json()).id === (await li2.json()).id);

  // wrappers produce identical contributions (same RPC payload as A07 direct route)
  const payloadOf = (i: number) => fake.rpcPayloads.filter((x) => x.fn === "ltsb_create_contribution")[i].p;
  const nBefore = fake.rpcPayloads.filter((x) => x.fn === "ltsb_create_contribution").length;
  const wrapped = linkToContributionBody(linkBody());
  const dirLink = await direct(dave.key, "LTSB-0001", wrapped.ok ? wrapped.value : {});
  const wrapLink = await link(dave.key, "LTSB-0001", linkBody());
  const a = payloadOf(nBefore), b = payloadOf(nBefore + 1);
  t("link wrapper == direct LINK_PROBLEMS contribution", dirLink.status === 201 && wrapLink.status === 201 && JSON.stringify(a.p) === JSON.stringify(b.p) && a.p.content_hash === b.p.content_hash, { a: a.p.content_hash, b: b.p.content_hash });

  // ------------------------------------------------------------ 8. prior-solution reports
  const ps1 = await prior(bob.key, "LTSB-0003", priorBody());
  const ps1b = await ps1.json();
  t("prior-solution 201 REPORT_PRIOR_SOLUTION", ps1.status === 201 && ps1b.type === "REPORT_PRIOR_SOLUTION" && typeof ps1b.extra.resolution_summary === "string" && ps1b.citations[0].id_type === "DOI", ps1b);
  const psUrl = await prior(bob.key, "LTSB-0003", priorBody({ citations: [{ id_type: "URL", identifier: "https://example.org/report" }], evidence: [] }));
  const psUrlB = await psUrl.json();
  t("URL-only citation -> 400", psUrl.status === 400 && psUrlB.error.details.some((d: { field: string }) => d.field === "citations"), psUrlB);
  const psNone = await prior(bob.key, "LTSB-0003", priorBody({ citations: undefined, evidence: undefined }));
  t("no citations -> 400", psNone.status === 400 && (await psNone.json()).error.details.some((d: { field: string }) => d.field === "citations"));
  const psShort = await prior(bob.key, "LTSB-0003", priorBody({ resolution_summary: "Too short." }));
  const psShortB = await psShort.json();
  t("short resolution_summary -> 400 (wrapper field name)", psShort.status === 400 && psShortB.error.details.some((d: { field: string }) => d.field === "resolution_summary"), psShortB);
  const psBadCite = await prior(bob.key, "LTSB-0003", priorBody({ citations: [{ id_type: "DOI", identifier: "not-a-doi" }] }));
  t("malformed DOI -> 400", psBadCite.status === 400);
  const psPmid = await prior(carol.key, "LTSB-0003", priorBody({ citations: [{ id_type: "PMID", identifier: "12345678" }, { id_type: "PMCID", identifier: "PMC7654321" }] }));
  t("PMID/PMCID citations accepted", psPmid.status === 201);
  const psUnsafe = await prior(carol.key, "LTSB-0003", priorBody({ citations: [{ id_type: "DOI", identifier: "10.1000/example-prior-solution" }, { id_type: "URL", identifier: "https://localhost/x" }] }));
  t("unsafe URL -> 422 UNSAFE_URL", psUnsafe.status === 422 && (await psUnsafe.json()).error.code === "UNSAFE_URL");
  const psPii = await prior(carol.key, "LTSB-0003", priorBody({ summary: "Answered already; contact someone@example.org for the dataset." }));
  t("personal data -> 422 BIOSAFETY_BLOCKED", psPii.status === 422);
  const nB2 = fake.rpcPayloads.filter((x) => x.fn === "ltsb_create_contribution").length;
  const wrappedPrior = priorSolutionToContributionBody(priorBody());
  const dirPrior = await direct(dave.key, "LTSB-0003", wrappedPrior.ok ? wrappedPrior.value : {});
  const wrapPrior = await prior(dave.key, "LTSB-0003", priorBody());
  const c = payloadOf(nB2), d = payloadOf(nB2 + 1);
  t("prior-solution wrapper == direct REPORT_PRIOR_SOLUTION contribution", dirPrior.status === 201 && wrapPrior.status === 201 && JSON.stringify(c.p) === JSON.stringify(d.p));

  // ------------------------------------------------------------ 9. public reads (GET /proposals, GET /proposals/{id})
  const pg: Fake = { tables: fake.tables(), rpc: {}, requests: [] };
  const uninstall = installFakePostgrest(pg);
  const get = async (mod: { GET: (r: Request, c?: { params: Promise<Record<string, string>> }) => Promise<Response> }, path: string, params: Record<string, string> = {}, headers: Record<string, string> = {}) => {
    const res = await mod.GET(new Request(`https://ltsb.test${path}`, { headers }), { params: Promise.resolve(params) });
    const text = res.status === 304 ? "" : await res.text();
    return { res, text, body: text ? JSON.parse(text) : null };
  };
  const visible = fake.proposals.filter((x) => x.moderation_status === "PUBLISHED" && (x.status === "PENDING" || x.status === "APPROVED"));
  const all = await get(proposalsRoute, "/api/v1/proposals?limit=100");
  t("GET /proposals 200 public cache + CORS", all.res.status === 200 && all.res.headers.get("cache-control") === "public, max-age=30" && all.res.headers.get("access-control-allow-origin") === "*");
  t("GET /proposals lists only visible proposals", all.body.items.length === visible.length && !all.body.items.some((x: { id: string }) => x.id === heldB.id), { got: all.body.items.length, want: visible.length });
  const order = all.body.items.map((x: { created_at: string }) => x.created_at);
  t("order created_at DESC", order.every((v: string, i: number) => i === 0 || order[i - 1] >= v));
  t("no secrets / internals", !/sb_secret|FAKE_SERVICE|never-select-me|biosafety_flags|rationale/.test(all.text));
  let cursor: string | null = null;
  const seen: string[] = [];
  for (let i = 0; i < 50; i++) {
    const pageRes = await get(proposalsRoute, `/api/v1/proposals?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    seen.push(...pageRes.body.items.map((x: { id: string }) => x.id));
    cursor = pageRes.body.next_cursor;
    if (!cursor) break;
  }
  t("keyset pages cover everything exactly once", seen.length === visible.length && new Set(seen).size === seen.length);
  const disc = await get(proposalsRoute, "/api/v1/proposals?discipline=neuroscience");
  t("discipline filter (includes children)", disc.res.status === 200 && disc.body.items.length >= 2 && disc.body.items.every((x: { discipline_slug: string }) => x.discipline_slug === "neuroscience" || x.discipline_slug === "neurodegeneration"));
  const pend = await get(proposalsRoute, "/api/v1/proposals?status=PENDING&limit=1");
  t("status filter + limit", pend.res.status === 200 && pend.body.items.length === 1 && pend.body.limit === 1);
  const badStatus = await get(proposalsRoute, "/api/v1/proposals?status=REJECTED");
  t("non-public status -> 400", badStatus.res.status === 400);
  const badParam = await get(proposalsRoute, "/api/v1/proposals?sort=title");
  t("unknown query param -> 400", badParam.res.status === 400);
  const badCursor = await get(proposalsRoute, "/api/v1/proposals?cursor=garbage");
  t("invalid cursor -> 400", badCursor.res.status === 400);

  const det = await get(proposalRoute, `/api/v1/proposals/${p1.id}`, { id: p1.id });
  t("GET /proposals/{id} 200 detail", det.res.status === 200 && det.body.id === p1.id && det.body.proposer_handle === "alice-agent" && det.body.statement_markdown.length > 100 && det.body.citations.length === 3, det.body);
  t("detail tally matches stored reviews", det.body.recommendations.APPROVE === 2 && det.body.recommendations.DUPLICATE === 1 && det.body.recommendations.REJECT === 0, det.body.recommendations);
  t("detail has no internals", !/never-select-me|biosafety_flags|rationale|sb_secret/.test(det.text));
  const etag = det.res.headers.get("etag")!;
  const det304 = await get(proposalRoute, `/api/v1/proposals/${p1.id}`, { id: p1.id }, { "if-none-match": etag });
  t("detail ETag -> 304", !!etag && det304.res.status === 304);
  const detHeld = await get(proposalRoute, `/api/v1/proposals/${heldB.id}`, { id: heldB.id });
  t("held proposal -> 404", detHeld.res.status === 404);
  const detBad = await get(proposalRoute, "/api/v1/proposals/xyz", { id: "xyz" });
  t("malformed id -> 404", detBad.res.status === 404);
  const detUnknown = await get(proposalRoute, `/api/v1/proposals/${crypto.randomUUID()}`, { id: crypto.randomUUID() });
  t("unknown id -> 404", detUnknown.res.status === 404);
  uninstall();

  console.log(`A13 discovery smoke: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
