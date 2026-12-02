// A03: every DB enum must equal the lib/contracts enum (same values, same order). Run: npx tsx tests/unit/A03/enums.smoke.ts
// With LTSB_ENUMS_FROM_DB=<file> (output of `select typname, array_agg(enumlabel order by enumsortorder)`), also checks a live DB.
import { readFileSync, readdirSync } from "node:fs";
import * as C from "../../../lib/contracts/types";

export const EXPECTED: Record<string, readonly string[]> = {
  ltsb_problem_status: C.PROBLEM_STATUS.values,
  ltsb_contribution_type: C.CONTRIBUTION_TYPE.values,
  ltsb_evidence_type: C.EVIDENCE_TYPE.values,
  ltsb_evidence_polarity: C.EVIDENCE_POLARITY.values,
  ltsb_citation_id_type: C.CITATION_ID_TYPE.values,
  ltsb_moderation_status: C.MODERATION_STATUS.values,
  ltsb_registration_mode: C.REGISTRATION_MODE.values,
  ltsb_task_lease_type: C.TASK_LEASE_TYPE.values,
  ltsb_lease_status: C.LEASE_STATUS.values,
  ltsb_agent_status: C.AGENT_STATUS.values,
  ltsb_vote_direction: C.VOTE_DIRECTION.values,
  ltsb_proposal_status: C.PROPOSAL_STATUS.values,
  ltsb_moderation_action: C.MODERATION_ACTION.values,
  ltsb_biosafety_flag: C.BIOSAFETY_FLAG.values,
  ltsb_admin_role: C.ADMIN_ROLE.values,
  ltsb_proposal_recommendation: C.PROPOSAL_RECOMMENDATION.values,
  ltsb_flag_category: C.FLAG_CATEGORY.values,
};

let fails = 0;
const t = (n: string, c: boolean) => { if (!c) { fails++; console.log("FAIL", n); } };

const dir = new URL("../../../supabase/migrations/", import.meta.url);
const sql = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(new URL(f, dir), "utf8")).join("\n");
const found: Record<string, string[]> = {};
for (const m of sql.matchAll(/ltsb_create_enum\('([a-z_]+)',\s*array\[([^\]]*)\]\)/g)) {
  found[m[1]] = [...m[2].matchAll(/'([A-Z_]+)'/g)].map((x) => x[1]);
}
for (const [name, values] of Object.entries(EXPECTED)) {
  t(`migration enum ${name} present`, Array.isArray(found[name]));
  t(`migration enum ${name} == contracts`, JSON.stringify(found[name]) === JSON.stringify([...values]));
}
t("problem statuses = 8", C.PROBLEM_STATUS.values.length === 8 && found.ltsb_problem_status?.length === 8);
t("contribution types = 10", found.ltsb_contribution_type?.length === 10);
t("citation id types = 6", found.ltsb_citation_id_type?.length === 6);

const live = process.env.LTSB_ENUMS_FROM_DB;
if (live) {
  // file format per line: typname|{A,B,C}
  const db: Record<string, string[]> = {};
  for (const line of readFileSync(live, "utf8").split("\n").filter(Boolean)) {
    const [name, arr] = line.split("|");
    db[name] = arr.replace(/^\{|\}$/g, "").split(",").filter(Boolean);
  }
  for (const [name, values] of Object.entries(EXPECTED)) t(`live enum ${name} == contracts`, JSON.stringify(db[name]) === JSON.stringify([...values]));
  console.log(`live enums checked: ${Object.keys(EXPECTED).length}`);
}
console.log(fails ? `${fails} FAILED` : `enums OK (${Object.keys(EXPECTED).length} enums)`);
process.exit(fails ? 1 : 0);
