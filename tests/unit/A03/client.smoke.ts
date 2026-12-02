// A03: lib/db client behaviour with a fake fetch (no network). Run: npx tsx tests/unit/A03/client.smoke.ts
import { DbClient, DbError, getPublicClient, getServiceClient, mapDbError, sha256Hex, isDbConfigured } from "../../../lib/db/client";
import { ltsb, PUBLIC_VIEWS } from "../../../lib/db/rpc";

let fails = 0;
const t = (n: string, c: boolean) => { if (!c) { fails++; console.log("FAIL", n); } };
const asyncT = async (n: string, f: () => Promise<boolean>) => { try { t(n, await f()); } catch (e) { t(`${n} threw ${(e as Error).message}`, false); } };

async function main() {
  // error mapping
  const e1 = mapDbError(400, { code: "P0001", message: "LTSB:SELF_VOTE_FORBIDDEN:Agents cannot vote on their own contributions." });
  t("ltsb code mapped", e1 instanceof DbError && e1.code === "SELF_VOTE_FORBIDDEN" && e1.message.startsWith("Agents cannot"));
  const e2 = mapDbError(400, { code: "P0001", message: "LTSB:DUPLICATE_PROPOSAL:dup", details: JSON.stringify([{ problem_id: "LTSB-0001", similarity: 0.9 }]) });
  t("duplicate candidates carried", e2.code === "DUPLICATE_PROPOSAL" && Array.isArray(e2.data) && e2.details?.length === 1);
  t("unknown LTSB code -> INTERNAL", mapDbError(400, { code: "P0001", message: "LTSB:NOPE:x" }).code === "INTERNAL");
  t("23505 -> CONFLICT", mapDbError(409, { code: "23505", message: "dup" }).code === "CONFLICT");
  t("23514 -> VALIDATION_FAILED", mapDbError(400, { code: "23514", message: "check" }).code === "VALIDATION_FAILED");
  t("5xx -> SERVICE_UNAVAILABLE", mapDbError(503, null).code === "SERVICE_UNAVAILABLE" && mapDbError(503, null).retryAfterSeconds === 30);
  t("42501 -> INTERNAL (never leak)", mapDbError(401, { code: "42501", message: "permission denied for table agent_api_keys" }).message === "Unexpected database error.");

  // fake fetch
  const calls: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/rpc/ltsb_vote_fail")) return new Response(JSON.stringify({ code: "P0001", message: "LTSB:NOT_FOUND:Unknown contribution." }), { status: 400 });
    if (url.includes("/rest/v1/v_public_problems")) return new Response(JSON.stringify([{ id: "LTSB-0001" }]), { status: 200, headers: { "content-range": "0-0/123" } });
    return new Response(JSON.stringify({ db: "ok" }), { status: 200 });
  }) as unknown as typeof fetch;
  const legacy = new DbClient("https://x.supabase.co/", "eyJlegacy.jwt.key", { fetchImpl: fake });
  await asyncT("rpc ok", async () => (await legacy.rpc<{ db: string }>("ltsb_health")).db === "ok");
  t("rpc url", calls[0].url === "https://x.supabase.co/rest/v1/rpc/ltsb_health");
  const h0 = calls[0].init.headers as Record<string, string>;
  t("legacy key in apikey + authorization", h0.apikey === "eyJlegacy.jwt.key" && h0.authorization === "Bearer eyJlegacy.jwt.key");
  const modern = new DbClient("https://x.supabase.co", "sb_secret_abc", { fetchImpl: fake });
  await modern.rpc("ltsb_health", { p_a: 1, p_b: undefined });
  const h1 = calls[1].init.headers as Record<string, string>;
  t("sb_ key only in apikey", h1.apikey === "sb_secret_abc" && !("authorization" in h1));
  t("undefined args dropped", calls[1].init.body === JSON.stringify({ p_a: 1 }));
  await asyncT("rpc error mapped", async () => { try { await legacy.rpc("ltsb_vote_fail"); return false; } catch (e) { return e instanceof DbError && e.code === "NOT_FOUND"; } });
  await asyncT("rpc name guarded", async () => { try { await legacy.rpc("drop_everything"); return false; } catch (e) { return (e as DbError).code === "INTERNAL"; } });
  await asyncT("select with count", async () => { const r = await legacy.select(PUBLIC_VIEWS.problems, "select=id&limit=1", { count: true }); return r.rows.length === 1 && r.count === 123; });
  await asyncT("relation guarded", async () => { try { await legacy.select("x;drop", ""); return false; } catch (e) { return (e as DbError).code === "INTERNAL"; } });
  const hang = (async (_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
  await asyncT("timeout -> SERVICE_UNAVAILABLE", async () => { try { await new DbClient("https://x", "k", { fetchImpl: hang, timeoutMs: 20 }).rpc("ltsb_health"); return false; } catch (e) { return (e as DbError).code === "SERVICE_UNAVAILABLE"; } });

  // env handling
  await asyncT("no env -> SERVICE_UNAVAILABLE", async () => { try { getServiceClient({}); return false; } catch (e) { return (e as DbError).code === "SERVICE_UNAVAILABLE"; } });
  t("service prefers secret key", getServiceClient({ SUPABASE_URL: "https://x", SUPABASE_SECRET_KEY: "sb_secret_1", SUPABASE_SERVICE_ROLE_KEY: "jwt" }) instanceof DbClient);
  t("public client", getPublicClient({ SUPABASE_URL: "https://x", SUPABASE_ANON_KEY: "anon" }) instanceof DbClient);
  t("isDbConfigured", isDbConfigured({ SUPABASE_URL: "https://x", SUPABASE_SERVICE_ROLE_KEY: "k" }) && !isDbConfigured({}));

  // typed wrappers send the SQL argument names
  calls.length = 0;
  await ltsb(legacy).vote({ agentId: "a", contributionId: "c", direction: "UP", rationale: "r" });
  t("vote wrapper args", calls[0].url.endsWith("/rpc/ltsb_cast_or_update_vote") && JSON.parse(String(calls[0].init.body)).p_direction === "UP");
  t("sha256", (await sha256Hex("abc")) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

  console.log(fails ? `${fails} FAILED` : "lib/db client OK");
  process.exit(fails ? 1 : 0);
}
main();
