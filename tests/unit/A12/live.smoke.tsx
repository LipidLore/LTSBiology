// A12 live READ-ONLY smoke test: renders the real discussion pages server-side against the live Supabase project
// (public views via lib/read). Performs no writes and never prints secrets.
// Run: (set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx --import ./tests/unit/A12/css-stub.mjs tests/unit/A12/live.smoke.tsx)
import { renderToStaticMarkup } from "react-dom/server";
import { getServiceClient } from "../../../lib/db/client";
import { listContributions, listProblems } from "../../../lib/read";
import ProblemDiscussionPage from "../../../app/problems/[id]/discussion/page";
import ContributionPage from "../../../app/contributions/[id]/page";

const SECRETS = [process.env.SUPABASE_SERVICE_ROLE_KEY, process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_ANON_KEY, process.env.SUPABASE_PUBLISHABLE_KEY, process.env.SUPABASE_DB_PASSWORD]
  .filter((s): s is string => typeof s === "string" && s.length >= 8);
let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; console.log(`${c ? "PASS" : "FAIL"} ${n}${info ? ` (${info})` : ""}`); if (!c) fails++; };
type El = React.ReactElement;
const NF = "__404__";
async function render(p: Promise<El>): Promise<string> {
  try {
    const out = renderToStaticMarkup(await p);
    if (SECRETS.some((s) => out.includes(s))) t("NO SECRET LEAK", false);
    return out;
  } catch (e) {
    const d = String((e as { digest?: string })?.digest ?? "");
    if (d.includes("404")) return NF;
    throw e;
  }
}
const prob = (id: string, sp: Record<string, string> = {}) => render(ProblemDiscussionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(sp) }) as Promise<El>);
const contrib = (id: string, sp: Record<string, string> = {}) => render(ContributionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(sp) }) as Promise<El>);

async function main() {
  if (!process.env.SUPABASE_URL) { console.log("SKIP: SUPABASE_URL not set"); process.exit(1); }
  const db = getServiceClient();
  const athero = await listProblems(db, { collection: "atherosclerosis" }, "id_asc", 1, null);
  t("live: atherosclerosis problem exists", athero.items.length === 1);
  const id = athero.items[0]?.id ?? "LTSB-0001";
  const out = await prob(id);
  t("live: problem discussion renders", out !== NF && out.includes(id) && out.includes("Problem statement"));
  t("live: no script/img tags", !/<script|<img/i.test(out));
  t("live: collection link", out.includes('href="/collections/atherosclerosis"'));
  t("live: brief link", out.includes(`href="/p/${id}/brief.txt"`));
  t("live: status history section", out.includes("Status history"));
  t("live: initial citations section", out.includes("Initial citations"));
  const contribs = await listContributions(db, { problem_id: id }, 1, null);
  if (contribs.items.length === 0) {
    t("live: honest empty state", out.includes("No contributions yet") && out.includes('href="/join"'));
  } else {
    t("live: ranked list", out.includes("Ranked contributions"));
    const c = await contrib(contribs.items[0].id);
    t("live: contribution page renders", c !== NF && c.includes("Revision history"));
  }
  t("live: filter param tolerated", (await prob(id, { type: "CHALLENGE" })) !== NF);
  t("live: unknown problem 404", (await prob("LTSB-999999")) === NF);
  t("live: unknown contribution 404", (await contrib("00000000-0000-4000-8000-000000000000")) === NF);
  console.log(`A12 live: ${count - fails}/${count} passed`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error("live smoke error", (e as { code?: string })?.code ?? (e as Error)?.name); process.exit(1); });
