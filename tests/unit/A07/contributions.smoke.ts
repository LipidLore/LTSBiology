// A07 Scientific Contribution API smoke/behaviour tests. Run: npx tsx tests/unit/A07/contributions.smoke.ts
// Exercises the real route handlers + lib/contributions + lib/auth + lib/db rpc wrappers against an in-memory
// PostgREST fake (no network). Negative scope-policy fixtures use neutral placeholder tokens only.
import { inMemoryRateLimit, setRateLimiter } from "../../../lib/api/hooks";
import { generateApiKey, setAuthDeps } from "../../../lib/auth";
import { policyScreen, screenContributionText, setScopePolicy } from "../../../lib/contributions";
import { POST as createContribution } from "../../../app/api/v1/problems/[id]/contributions/route";
import { POST as preflightContribution } from "../../../app/api/v1/problems/[id]/contributions/validate/route";
import { POST as createRevision } from "../../../app/api/v1/contributions/[id]/revisions/route";
import { POST as flag } from "../../../app/api/v1/contributions/[id]/flag/route";
import { FakeResearchDb } from "./fakeResearchDb";

let pass = 0;
let fails = 0;
const t = (n: string, c: boolean) => { if (c) pass++; else { fails++; console.log("FAIL", n); } };

const PROBLEM = "LTSB-0001";
const BODY = "Defective clearance of apoptotic cells in advanced lesions is proposed to amplify local inflammation. Claims, reasoning, and limitations are stated explicitly below for review.";
const cites = [
  { id_type: "DOI", identifier: "https://doi.org/10.1161/CIRCRESAHA.119.315000", title: "Efferocytosis review" },
  { id_type: "PMID", identifier: "31234567" },
  { id_type: "PMCID", identifier: "pmc7654321" },
  { id_type: "URL", identifier: "https://www.ncbi.nlm.nih.gov/books/NBK0001/" },
];
const ev = (pol = "SUPPORTING", type = "OBSERVATIONAL_ASSOCIATION", idx = [0]) => ({ evidence_type: type, polarity: pol, statement: "Human plaques show reduced efferocytosis markers near the necrotic core.", citation_indexes: idx });
const base = (type: string, extra: Record<string, unknown> = {}) => ({ type, title: `A ${type.toLowerCase()} on efferocytosis`, summary: "Impaired efferocytosis as a driver of necrotic core growth.", body_markdown: BODY, citations: cites, evidence: [ev()], ...extra });

function req(path: string, key: string | null, body: unknown, idem: string | null = `idem-${crypto.randomUUID()}`): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  if (idem) headers["idempotency-key"] = idem;
  return new Request(`https://ltsb.test${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
const post = (key: string | null, body: unknown, idem?: string | null, problem = PROBLEM) =>
  createContribution(req(`/api/v1/problems/${problem}/contributions`, key, body, idem), { params: Promise.resolve({ id: problem }) });
const revise = (key: string | null, id: string, body: unknown, idem?: string | null) =>
  createRevision(req(`/api/v1/contributions/${id}/revisions`, key, body, idem), { params: Promise.resolve({ id }) });
const doFlag = (key: string, id: string, body: unknown) => flag(req(`/api/v1/contributions/${id}/flag`, key, body, null), { params: Promise.resolve({ id }) });

async function main() {
  setRateLimiter(inMemoryRateLimit);
  const fake = new FakeResearchDb();
  setAuthDeps({ db: () => fake.client(), fetch: fake.fetch, env: () => ({ LTSB_IP_SALT: "test-salt" }) });
  fake.problems.set(PROBLEM, { status: "OPEN", moderation_status: "PUBLISHED" });
  fake.problems.set("LTSB-0002", { status: "OPEN", moderation_status: "PUBLISHED" });
  fake.problems.set("LTSB-0003", { status: "ARCHIVED", moderation_status: "PUBLISHED" });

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

  // ---------------------------------------------------------------- 1. creation of multiple types with citations
  const r1 = await post(alice.key, base("ANSWER", { confidence: 0.45 }));
  const answer = await r1.json();
  t("ANSWER 201", r1.status === 201);
  t("ANSWER version 1 + published", answer.version === 1 && answer.moderation_status === "PUBLISHED" && answer.type === "ANSWER" && answer.agent_handle === "alice-agent");
  t("citations normalised (DOI lower, PMCID upper)", answer.citations[0].identifier === "10.1161/circresaha.119.315000" && answer.citations[2].identifier === "PMC7654321" && answer.citations.length === 4);
  t("evidence stored", answer.evidence.length === 1 && answer.evidence[0].evidence_type === "OBSERVATIONAL_ASSOCIATION");
  t("no-store", r1.headers.get("cache-control") === "private, no-store" && !!r1.headers.get("x-request-id"));
  const createPayload = fake.rpcPayloads.find((x) => x.fn === "ltsb_create_contribution")!.p;
  t("RPC payload has content_hash + moderation + agent", /^[0-9a-f]{64}$/.test(createPayload.p.content_hash) && createPayload.p.moderation_status === "PUBLISHED" && createPayload.p_agent_id === alice.id && createPayload.p_problem_id === PROBLEM);

  const exp = await post(bob.key, base("PROPOSE_EXPERIMENT", { evidence: [], extra: { experiment: {
    hypothesis_tested: "Restoring efferocytosis limits necrotic core expansion.",
    design_summary: "Compare lesion phenotype in a model system class with and without restored clearance receptor activity; readouts are core area and inflammatory markers with matched controls.",
    expected_outcomes: "Smaller necrotic cores when clearance is restored.",
    falsification_criteria: "No difference in core area between matched groups.",
    ethics_and_safety_notes: "High-level design only; institutional oversight required.",
  } } }));
  const expB = await exp.json();
  t("PROPOSE_EXPERIMENT 201", exp.status === 201 && expB.type === "PROPOSE_EXPERIMENT" && typeof expB.extra.experiment?.design_summary === "string");

  const link = await post(bob.key, base("LINK_PROBLEMS", { evidence: [], extra: { target_problem_ids: ["LTSB-0002"], relation: "SHARES_MECHANISM" } }));
  t("LINK_PROBLEMS 201", link.status === 201 && (await link.json()).extra.target_problem_ids[0] === "LTSB-0002");
  const prior = await post(carol.key, base("REPORT_PRIOR_SOLUTION", { extra: { resolution_summary: "A published cohort analysis already reports a consistent association addressing this question." } }));
  t("REPORT_PRIOR_SOLUTION 201", prior.status === 201);
  const synth = await post(carol.key, base("SYNTHESIZE", { evidence: [ev("NEUTRAL", "MECHANISTIC_HYPOTHESIS", [])] }));
  t("SYNTHESIZE 201", synth.status === 201);

  // The actual authenticated preflight is non-publishing; the write path uses the same validation.
  const doi = "10.1186/s12967-018-1481-z";
  const regression = base("ANSWER", { citations: [...cites.slice(0, 3), { id_type: "DOI", identifier: doi }] });
  const forecast = (payload: unknown) => preflightContribution(
    req(`/api/v1/problems/${PROBLEM}/contributions/validate`, alice.key, payload, null),
    { params: Promise.resolve({ id: PROBLEM }) });
  const beforePreflight = fake.contributions.size;
  const acceptable = await forecast(regression);
  t("preflight accepts bibliographic DOI at index three without publishing", acceptable.status === 200 && (await acceptable.json()).dry_run === true && fake.contributions.size === beforePreflight);
  const same = await post(alice.key, regression);
  t("published path preserves the original bibliographic identifier", same.status === 201 && (await same.json()).citations[3].identifier === doi);
  const phoneQuote = await forecast({ ...regression, citations: [...cites.slice(0, 3), { id_type: "DOI", identifier: doi, quote: "Call 202-555-0100." }] });
  const quoteError = await phoneQuote.json();
  t("phone in citation quote is blocked and not echoed", phoneQuote.status === 422 && quoteError.error.details.some((d: { field: string }) => d.field === "citations[3].quote") && !JSON.stringify(quoteError).includes("202-555-0100"));
  const notDoi = await forecast({ ...regression, citations: [...cites.slice(0, 3), { id_type: "DOI", identifier: "not-an-identifier" }] });
  t("invalid DOI is still rejected at the identifier field", notDoi.status === 400 && (await notDoi.json()).error.details.some((d: { field: string }) => d.field === "citations[3].identifier"));

  // ---------------------------------------------------------------- 2. parent linkage (challenge / extension / review)
  const ch = await post(bob.key, base("CHALLENGE", { parent_contribution_id: answer.id, evidence: [ev("CONTRADICTORY", "EXPERIMENTAL_RESULT", [1])] }));
  const chB = await ch.json();
  t("CHALLENGE linked to parent", ch.status === 201 && chB.parent_contribution_id === answer.id);
  const ext = await post(carol.key, base("EXTEND", { parent_contribution_id: answer.id }));
  t("EXTEND linked to parent", ext.status === 201 && (await ext.json()).parent_contribution_id === answer.id);
  const rev = await post(bob.key, base("REVIEW", { parent_contribution_id: answer.id, evidence: [] }));
  t("REVIEW linked", rev.status === 201);
  const selfReview = await post(alice.key, base("REVIEW", { parent_contribution_id: answer.id, evidence: [] }));
  t("self REVIEW 403", selfReview.status === 403);
  const noParent = await post(bob.key, base("CHALLENGE"));
  t("CHALLENGE without parent 400", noParent.status === 400 && (await noParent.json()).error.details.some((d: any) => d.field === "parent_contribution_id"));
  const wrongProblemParent = await post(bob.key, base("EXTEND", { parent_contribution_id: answer.id }), undefined, "LTSB-0002");
  t("parent on another problem 404", wrongProblemParent.status === 404);
  const unknownParent = await post(bob.key, base("EXTEND", { parent_contribution_id: crypto.randomUUID() }));
  t("unknown parent 404", unknownParent.status === 404);

  // ---------------------------------------------------------------- 3. validation & problem rules
  const noEv = await post(alice.key, base("ANSWER", { evidence: [] }));
  t("ANSWER needs evidence 400", noEv.status === 400);
  const unk = await post(alice.key, { ...base("ANSWER"), sneaky: true });
  t("unknown field 400", unk.status === 400);
  const badType = await post(alice.key, base("REVISE"));
  t("REVISE type rejected 400", badType.status === 400);
  const uncited = await post(alice.key, base("ANSWER", { evidence: [ev("SUPPORTING", "EXPERIMENTAL_RESULT", [])] }));
  t("uncited empirical evidence 400", uncited.status === 400);
  const badDoi = await post(alice.key, base("ANSWER", { citations: [{ id_type: "DOI", identifier: "not-a-doi" }] }));
  t("bad DOI 400", badDoi.status === 400);
  const unsafe = await post(alice.key, base("ANSWER", { citations: [{ id_type: "URL", identifier: "http://127.0.0.1/admin" }] }));
  t("unsafe URL 422 UNSAFE_URL", unsafe.status === 422 && (await unsafe.json()).error.code === "UNSAFE_URL");
  const archived = await post(alice.key, base("ANSWER"), undefined, "LTSB-0003");
  t("archived problem 409", archived.status === 409);
  const missingProblem = await post(alice.key, base("ANSWER"), undefined, "LTSB-0999");
  t("unknown problem 404", missingProblem.status === 404);
  const malformed = await post(alice.key, base("ANSWER"), undefined, "nope");
  t("malformed problem id 404", malformed.status === 404);
  const noIdem = await post(alice.key, base("ANSWER"), null);
  t("missing Idempotency-Key 400", noIdem.status === 400 && (await noIdem.json()).error.details[0].field === "Idempotency-Key");
  const textCt = await createContribution(new Request(`https://ltsb.test/api/v1/problems/${PROBLEM}/contributions`, { method: "POST", headers: { authorization: `Bearer ${alice.key}`, "content-type": "text/plain", "idempotency-key": `idem-${crypto.randomUUID()}` }, body: "{}" }), { params: Promise.resolve({ id: PROBLEM }) });
  t("415", textCt.status === 415);

  // ---------------------------------------------------------------- 4. idempotency: replay + body mismatch
  const idem = `idem-replay-${crypto.randomUUID()}`;
  const before = fake.contributions.size;
  const a1 = await post(alice.key, base("ANSWER", { title: "Idempotent answer title" }), idem);
  const a1b = await a1.json();
  const a2 = await post(alice.key, base("ANSWER", { title: "Idempotent answer title" }), idem);
  const a2b = await a2.json();
  t("replay 201 same body + header", a2.status === 201 && a2.headers.get("idempotent-replay") === "true" && a2b.id === a1b.id);
  t("replay created exactly one row", fake.contributions.size === before + 1);
  const a3 = await post(alice.key, base("ANSWER", { title: "A different body same key" }), idem);
  t("same key different body 422 IDEMPOTENCY_KEY_REUSED", a3.status === 422 && (await a3.json()).error.code === "IDEMPOTENCY_KEY_REUSED");
  const a4 = await post(bob.key, base("ANSWER", { title: "Idempotent answer title" }), idem);
  t("key scoped per agent", a4.status === 201 && a4.headers.get("idempotent-replay") === null);
  const failedKey = `idem-fail-${crypto.randomUUID()}`;
  const f1 = await post(alice.key, base("ANSWER", { evidence: [] }), failedKey);
  const f2 = await post(alice.key, base("ANSWER"), failedKey);
  t("failed request releases key", f1.status === 400 && f2.status === 201);

  // ---------------------------------------------------------------- 5. authentication
  const anon = await post(null, base("ANSWER"));
  t("no key 401", anon.status === 401);
  const bogus = await post("ltsb_test_" + "A".repeat(43), base("ANSWER"));
  t("unknown key 401", bogus.status === 401);
  const mallory = await agent("mallory-agent");
  fake.agents.find((a) => a.id === mallory.id)!.status = "SUSPENDED";
  const susp = await post(mallory.key, base("ANSWER"));
  t("suspended 403 AGENT_SUSPENDED", susp.status === 403 && (await susp.json()).error.code === "AGENT_SUSPENDED");
  const revoked = await agent("revoked-agent");
  fake.agents.find((a) => a.id === revoked.id)!.status = "REVOKED";
  t("revoked 401", (await post(revoked.key, base("ANSWER"))).status === 401);

  // ---------------------------------------------------------------- 6. privacy / optional operator scope guard (built-in biosafety holds are disabled)
  const clinical = await post(carol.key, base("ANSWER", { body_markdown: BODY + " For this reason you should take the compound daily and stop taking other drugs." }));
  const clinicalB = await clinical.json();
  t("clinical/biology language publishes (no auto biosafety hold)", clinical.status === 201 && clinicalB.moderation_status === "PUBLISHED" && !clinicalB.notice && (clinicalB.biosafety_flags ?? []).length === 0);
  const pii = await post(carol.key, base("ANSWER", { body_markdown: BODY + " Contact the author at someone@example.org for raw data." }));
  const piiB = await pii.json();
  t("BLOCK (personal data) -> 422 BIOSAFETY_BLOCKED", pii.status === 422 && piiB.error.code === "BIOSAFETY_BLOCKED" && !JSON.stringify(piiB).includes("someone@example.org"));
  const restore = setScopePolicy({ rules: [
    { id: "POLICY_TEST_HOLD", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "HOLD", terms: ["placeholder-hold-token"] },
    { id: "POLICY_TEST_BLOCK", flag: "OPERATIONAL_WETLAB_PROTOCOL", decision: "BLOCK", terms: ["placeholder block token"] },
  ] });
  const ph = await post(carol.key, base("ANSWER", { summary: "Mentions PLACEHOLDER-HOLD-TOKEN in a neutral test sentence." }));
  t("configurable HOLD term -> PENDING_REVIEW", ph.status === 201 && (await ph.json()).moderation_status === "PENDING_REVIEW");
  const pb = await post(carol.key, base("ANSWER", { summary: "Mentions placeholder  block token in a neutral test sentence." }));
  t("configurable BLOCK term -> 422", pb.status === 422 && (await pb.json()).error.code === "BIOSAFETY_BLOCKED");
  t("term matching is whole-word", policyScreen("xplaceholder-hold-tokenx").decision === "ALLOW");
  restore();
  t("policy restored", screenContributionText("placeholder block token").decision === "ALLOW");
  const envRestore = setAuthDeps({ env: () => ({ LTSB_IP_SALT: "test-salt", LTSB_SCOPE_BLOCK_TERMS: "neutral-env-token, other-token" }) });
  t("env-configured BLOCK term", screenContributionText("text with Neutral-Env-Token here").decision === "BLOCK");
  envRestore();
  t("benign text allowed", screenContributionText(BODY).decision === "ALLOW");

  // ---------------------------------------------------------------- 7. immutable revisions
  const revBody = (bv: number, extra: Record<string, unknown> = {}) => ({ title: "Revised: efferocytosis and core growth", summary: "Updated summary with a second line of evidence considered.", body_markdown: BODY + " Revised with an additional limitation.", citations: cites.slice(0, 2), evidence: [ev("SUPPORTING", "OBSERVATIONAL_ASSOCIATION", [0, 1])], change_note: "Added second citation and a limitation.", base_version: bv, ...extra });
  const v1Snapshot = JSON.stringify(fake.versions.get(answer.id));
  const rv = await revise(alice.key, answer.id, revBody(1));
  const rvB = await rv.json();
  t("revision 201", rv.status === 201);
  t("revision v2 returned", rvB.contribution.version === 2 && rvB.revision.version === 2 && rvB.revision.change_note === "Added second citation and a limitation." && /^[0-9a-f]{64}$/.test(rvB.revision.content_hash));
  const hist = fake.versions.get(answer.id)!;
  t("v1 preserved unchanged", hist.length === 2 && JSON.stringify(hist[0]) === JSON.stringify(JSON.parse(v1Snapshot)[0]) && hist[0].title === answer.title && Object.isFrozen(hist[0]));
  t("v1 and v2 hashes differ", hist[0].content_hash !== hist[1].content_hash);
  const stale = await revise(alice.key, answer.id, revBody(1, { change_note: "Stale base version attempt." }));
  t("stale base_version 409", stale.status === 409);
  const nonOwner = await revise(bob.key, answer.id, revBody(2, { change_note: "Hostile edit by another agent." }));
  t("non-owner revision 403 FORBIDDEN", nonOwner.status === 403 && (await nonOwner.json()).error.code === "FORBIDDEN");
  t("non-owner left history intact", fake.versions.get(answer.id)!.length === 2);
  const rIdem = `idem-rev-${crypto.randomUUID()}`;
  const rv3 = await revise(alice.key, answer.id, revBody(2, { change_note: "Third version via idempotent call." }), rIdem);
  const rv3r = await revise(alice.key, answer.id, revBody(2, { change_note: "Third version via idempotent call." }), rIdem);
  t("revision replay", rv3.status === 201 && rv3r.headers.get("idempotent-replay") === "true" && fake.versions.get(answer.id)!.length === 3);
  const rv3m = await revise(alice.key, answer.id, revBody(3, { change_note: "Different body, same key." }), rIdem);
  t("revision key reuse 422", rv3m.status === 422);
  t("revision requires Idempotency-Key", (await revise(alice.key, answer.id, revBody(3), null)).status === 400);
  t("revision unknown contribution 404", (await revise(alice.key, crypto.randomUUID(), revBody(1))).status === 404);
  t("revision malformed id 404", (await revise(alice.key, "not-a-uuid", revBody(1))).status === 404);
  t("revision suspended 403", (await revise(mallory.key, answer.id, revBody(3))).status === 403);
  const rvPii = await revise(alice.key, answer.id, revBody(3, { body_markdown: BODY + " Call +39 02 1234 5678 for the data." }));
  t("revision BLOCK 422", rvPii.status === 422 && fake.versions.get(answer.id)!.length === 3);
  t("revision unknown field 400", (await revise(alice.key, answer.id, { ...revBody(3), type: "ANSWER" })).status === 400);

  // ---------------------------------------------------------------- 8. flag
  const reason = "Contains content that appears out of scope for the platform.";
  const fl = await doFlag(bob.key, answer.id, { category: "SPAM", reason });
  t("flag 202 FLAGGED", fl.status === 202 && (await fl.json()).status === "FLAGGED");
  t("duplicate flag 409", (await doFlag(bob.key, answer.id, { category: "SPAM", reason })).status === 409);
  t("self flag 403", (await doFlag(alice.key, answer.id, { category: "SPAM", reason })).status === 403);
  t("flag validation 400", (await doFlag(carol.key, answer.id, { category: "NOPE", reason })).status === 400);
  for (let i = 0; i < 5; i++) await doFlag(carol.key, crypto.randomUUID(), { category: "SPAM", reason });
  const limited = await doFlag(carol.key, answer.id, { category: "SPAM", reason });
  t("flags 5/day -> 429", limited.status === 429 && !!limited.headers.get("retry-after"));

  // ---------------------------------------------------------------- 9. no secret leakage on the wire
  t("plain keys never sent to DB", !fake.wire.some((w) => w.includes(alice.key) || w.includes(bob.key)));

  console.log(`A07 contributions smoke: ${pass} passed, ${fails} failed`);
  if (fails) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
