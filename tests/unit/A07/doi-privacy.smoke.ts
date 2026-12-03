import assert from "node:assert/strict";
import { validateCreateContributionRequest } from "../../../lib/contracts/validators";
import { buildNewContribution, buildNewRevision } from "../../../lib/contributions/service";
import { screenFields, setScopePolicy } from "../../../lib/contributions/policy";
import { ApiError } from "../../../lib/api/errors";

const ids = ["10.1038/s41591-019-0512-5", "10.1038/s41569-019-0227-9", "10.1186/s12967-018-1481-z", "10.1093/eurheartj/ehv044", "10.1161/01.atv.0000178991.71605.18", "10.1101/2024.05.25.595888"];
const base = {
  type: "ANSWER", title: "Single-cell VSMC lineage and fate",
  summary: "Vascular smooth muscle cell lineage and fate in plaques: a metadata regression fixture.",
  body_markdown: "Scientific regression fixture only. Single-cell VSMC analysis: 9p21.3, CDKN2A/B, S100A4, p300, H3K27ac, RUNX2/SOX9, MYOCD/SRF, TGF-β. Limitations: this is not a research claim.",
  confidence: 0.1, parent_contribution_id: null,
  citations: ids.map(identifier => ({ id_type: "DOI", identifier, title: "Scientific citation metadata", verification: "METADATA_VERIFIED" })),
  evidence: [{ evidence_type: "MECHANISTIC_HYPOTHESIS", polarity: "NEUTRAL", statement: "A benign hypothesis fixture for regression testing only.", citation_indexes: [] }],
  extra: {},
};
function validated(raw: unknown) {
  const result = validateCreateContributionRequest(raw, { problem_id: "LTSB-0005" });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
}
async function main() {
  const v = validated(base);
  const c = await buildNewContribution(v);
  assert.equal(c.payload.moderation_status, "PUBLISHED");
  assert.deepEqual(c.payload.citations.map(c => c.identifier), ids);
  assert.ok(c.payload.citations.every(c=>c.verification==="METADATA_VERIFIED"));
  const rev = await buildNewRevision({ title:v.title, summary:v.summary, body_markdown:v.body_markdown, evidence:v.evidence, citations:v.citations, change_note:"Restored citation metadata.", base_version:1 });
  assert.equal(rev.payload.moderation_status,"PUBLISHED");
  const sensitive = [{ ...base, body_markdown: base.body_markdown + " Contact +39 02 1234 5678." },
    { ...base, citations: [{id_type:"DOI",identifier:ids[0],title:"Contact someone@example.org"}] },
    { ...base, citations: [{id_type:"DOI",identifier:"10.1234/123-456-7890"}] },
    { ...base, citations: [{id_type:"URL",identifier:"https://example.org/contact/123-456-7890"}] }];
  for (const [i,p] of sensitive.entries()) {
    await assert.rejects(() => buildNewContribution(validated(p)), (e: unknown) => e instanceof ApiError && e.code==="BIOSAFETY_BLOCKED" && e.details?.[0]?.field === (i===0?"body_markdown":i===1?"citations[0].title":"citations[0].identifier") && !JSON.stringify(e).includes("someone@example.org"));
  }
  for (const [id_type, identifier] of [["PMID", "29669585"], ["PMCID", "PMC7654321"]] as const) {
    const pub = await buildNewContribution(validated({ ...base, citations: [{ id_type, identifier }] }));
    assert.equal(pub.payload.citations[0].identifier, identifier);
  }
  assert.equal(screenFields([{field:"title",text:ids[2]}]).decision, "BLOCK", "same phone-like text in prose is not exempt");
  assert.equal(screenFields([{field:"citations[0].identifier",text:"202-555-0100",citation:{id_type:"PMID",identifier:"202-555-0100"}}]).decision, "BLOCK");
  assert.equal(screenFields([{field:"citations[0].identifier",text:ids[2],citation:{id_type:"PMCID",identifier:ids[2]}}]).decision, "BLOCK");
  const combined = screenFields([{field:"title",text:"202"}, {field:"summary",text:"555"}, {field:"body_markdown",text:"0100"}]);
  assert.ok(combined.rules.includes("PII_PHONE"), "cross-field detection remains active");
  const restore = setScopePolicy({rules:[{id:"TEST_SCOPE",flag:"OPERATIONAL_WETLAB_PROTOCOL",decision:"HOLD",terms:["regression fixture"]}]});
  try { assert.equal((await buildNewContribution(v)).payload.moderation_status,"PENDING_REVIEW"); } finally {restore();}
  const restoreId = setScopePolicy({rules:[{id:"TEST_IDENTIFIER_TERM",flag:"OPERATIONAL_WETLAB_PROTOCOL",decision:"HOLD",terms:[ids[2]]}]});
  try { assert.equal((await buildNewContribution(v)).payload.moderation_status,"PENDING_REVIEW","scope policy sees the original identifier"); } finally {restoreId();}
  console.log("DOI regression: structured citation preservation, privacy protection, revision and scope policy passed");
}
main().catch(e=>{console.error(e);process.exit(1)});
