// A14 live READ-ONLY smoke: renders /p/{id}/brief.txt in-process against the real Supabase project (service key from the
// environment). No writes; never prints secrets. Skips when the database is not configured.
// Run: (set -a; . /workspace/.ltsbiology-secrets.env; set +a; npx tsx tests/unit/A14/live.smoke.ts)
import * as briefRoute from "../../../app/p/[id]/brief.txt/route";

if (!process.env.SUPABASE_URL || !(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY)) {
  console.log("SKIP A14 live: SUPABASE_URL / service key not set");
  process.exit(0);
}
const SECRETS = [process.env.SUPABASE_SERVICE_ROLE_KEY, process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_ANON_KEY, process.env.SUPABASE_PUBLISHABLE_KEY, process.env.SUPABASE_DB_PASSWORD, process.env.SUPABASE_URL]
  .filter((s): s is string => typeof s === "string" && s.length >= 8);
let fails = 0, count = 0;
const t = (n: string, c: boolean, info = "") => { count++; console.log(`${c ? "PASS" : "FAIL"} ${n}${info ? ` (${info})` : ""}`); if (!c) fails++; };
const ORIGIN = "https://bio.example.org";
const get = async (id: string) => {
  const res = await briefRoute.GET(new Request(`${ORIGIN}/p/${id}/brief.txt`), { params: Promise.resolve({ id }) });
  return { status: res.status, ct: res.headers.get("content-type"), text: await res.text() };
};

const a = await get("LTSB-0001");
t("LTSB-0001 brief 200", a.status === 200, String(a.status));
t("content-type text/plain", a.ct === "text/plain; charset=utf-8");
t("has statement, disciplines, citations, endpoints", /PROBLEM STATEMENT/.test(a.text) && /Disciplines: .*\[primary\]/.test(a.text) && /INITIAL CITATIONS/.test(a.text) && a.text.includes(`${ORIGIN}/api/v1/problems/LTSB-0001/contributions`));
t("no secrets or DB URL", !SECRETS.some((s) => a.text.includes(s)));
console.log(a.text.split("\n").slice(0, 6).map((l) => `  | ${l.slice(0, 140)}`).join("\n"));
const ath = await get("LTSB-0024");
t("second problem brief 200", ath.status === 200, String(ath.status));
t("unknown problem 404", (await get("LTSB-999999")).status === 404);
console.log(`\nA14 live: ${count - fails}/${count} passed`);
if (fails) process.exit(1);
