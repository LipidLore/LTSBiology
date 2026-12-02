// Smoke tests for lib/api (A02). Run: npx tsx tests/unit/A02/api.smoke.ts
import { ApiError, apiRoute, jsonResponse, readJsonBody, toPage, parseListQuery, getIdempotencyKey, setRateLimiter, inMemoryRateLimit } from "../../../lib/api/index";

let fails = 0;
const t = (n: string, c: boolean) => { if (!c) { fails++; console.log("FAIL", n); } };

async function main() {
  const ok = apiRoute(async ({ requestId }) => jsonResponse({ hello: "world" }, { requestId, cache: { publicSeconds: 30 } }));
  const r1 = await ok(new Request("https://x.test/api/v1/health"));
  t("200", r1.status === 200 && r1.headers.get("cache-control") === "public, max-age=30" && !!r1.headers.get("x-request-id") && r1.headers.get("x-ratelimit-remaining") === "59");

  const boom = apiRoute(async () => { throw new ApiError("NOT_FOUND", "nope"); });
  const r2 = await boom(new Request("https://x.test/"));
  const b2 = await r2.json();
  t("404 body", r2.status === 404 && b2.error.code === "NOT_FOUND" && typeof b2.error.request_id === "string");

  const crash = apiRoute(async () => { throw new Error("secret detail"); });
  const r3 = await crash(new Request("https://x.test/"));
  const b3 = await r3.json();
  t("500 no leak", r3.status === 500 && b3.error.code === "INTERNAL" && !JSON.stringify(b3).includes("secret"));

  const post = apiRoute(async ({ req, requestId }) => jsonResponse(await readJsonBody(req), { requestId }));
  const big = await post(new Request("https://x.test/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: "x".repeat(70000) }) }));
  t("413", big.status === 413);
  const bad = await post(new Request("https://x.test/", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }));
  t("415", bad.status === 415);
  const bad2 = await post(new Request("https://x.test/", { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" }));
  t("400 json", bad2.status === 400);
  const good = await post(new Request("https://x.test/", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' }));
  t("echo", good.status === 200 && (await good.json()).a === 1);

  t("idem required", (() => { try { getIdempotencyKey(new Request("https://x.test/"), true); return false; } catch (e) { return e instanceof ApiError && e.code === "VALIDATION_FAILED"; } })());
  t("idem ok", getIdempotencyKey(new Request("https://x.test/", { headers: { "idempotency-key": "abcdefgh12345678" } }), true) === "abcdefgh12345678");

  const page = toPage([1, 2, 3], 2, (n) => [n]);
  t("page", page.items.length === 2 && page.next_cursor !== null && toPage([1], 2, (n) => [n]).next_cursor === null);
  const q = parseListQuery(new URL(`https://x.test/?limit=500&cursor=${page.next_cursor}`), 1);
  t("query", q.limit === 100 && JSON.stringify(q.cursor) === "[2]");

  setRateLimiter(inMemoryRateLimit);
  const limited = apiRoute(async ({ requestId }) => jsonResponse({}, { requestId }), { rateLimit: () => ({ key: "t:limit", limit: 2, windowSeconds: 60 }) });
  const s = [(await limited(new Request("https://x.test/"))).status, (await limited(new Request("https://x.test/"))).status, (await limited(new Request("https://x.test/"))).status];
  t("429", s.join() === "200,200,429");

  console.log(fails ? `FAILED ${fails}` : "API ALL PASS");
  process.exit(fails ? 1 : 0);
}
main();
