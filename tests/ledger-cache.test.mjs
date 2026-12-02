// The shared cache of the reads merged with the ledger (lib/edgecache.ts cachedIfOk, used by lib/db.ts ledgerCached):
// only a real merge is stored, a fallback is kept 30 s in the isolate, each key expires after its own ttl.
// Run: node --experimental-strip-types --test tests/ledger-cache.test.mjs (no Cache API here: the isolate's copy only).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: "stub:cloudflare-workers", shortCircuit: true, format: "module" };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "stub:cloudflare-workers") return { format: "module", source: "export const env = {};", shortCircuit: true };
    return next(url, context);
  },
});

const { cachedIfOk, cachedJSON } = await import("../lib/edgecache.ts");

let now = Date.parse("2026-12-01T12:00:00Z");
Date.now = () => now;
const counter = (ok = true) => {
  const c = { n: 0, ok };
  c.compute = async () => ({ value: { n: ++c.n }, ok: c.ok });
  return c;
};

test("a real merge is computed once and shared for its ttl", async () => {
  const c = counter();
  assert.deepEqual(await cachedIfOk("t:merged", 300, c.compute), { value: { n: 1 }, ok: true });
  now += 299_000;
  assert.deepEqual(await cachedIfOk("t:merged", 300, c.compute), { value: { n: 1 }, ok: true });
  // A plain cachedJSON reader of the same key gets the stored merge too.
  assert.deepEqual(await cachedJSON("t:merged", 300, async () => ({ n: -1 })), { n: 1 });
  now += 2_000;
  assert.deepEqual(await cachedIfOk("t:merged", 300, c.compute), { value: { n: 2 }, ok: true });
});

test("a windowed key (60 s) expires after 60 s while a 300 s key stays", async () => {
  const w = counter(), all = counter();
  await cachedIfOk("t:lb2:60", 60, w.compute);
  await cachedIfOk("t:lb2:", 300, all.compute);
  now += 61_000;
  assert.equal((await cachedIfOk("t:lb2:60", 60, w.compute)).value.n, 2);
  assert.equal((await cachedIfOk("t:lb2:", 300, all.compute)).value.n, 1);
});

test("a fallback (ok false) is returned, never stored, and recomputed after 30 s", async () => {
  const c = counter(false);
  assert.deepEqual(await cachedIfOk("t:fallback", 300, c.compute), { value: { n: 1 }, ok: false });
  now += 10_000;
  assert.deepEqual(await cachedIfOk("t:fallback", 300, c.compute), { value: { n: 1 }, ok: false }); // held 30 s in the isolate
  now += 21_000;
  c.ok = true; // the ledger is readable again
  assert.deepEqual(await cachedIfOk("t:fallback", 300, c.compute), { value: { n: 2 }, ok: true });
  now += 60_000;
  assert.deepEqual(await cachedIfOk("t:fallback", 300, c.compute), { value: { n: 2 }, ok: true });
});

test("a fallback is never what cachedJSON stores under the key", async () => {
  const c = counter(false);
  await cachedIfOk("t:shared", 300, c.compute);
  let plain = 0;
  assert.equal(await cachedJSON("t:shared", 300, async () => ++plain), 1);
});

test("concurrent callers share one computation, fallback included", async () => {
  const c = counter(false);
  const got = await Promise.all([1, 2, 3].map(() => cachedIfOk("t:flight", 300, c.compute)));
  assert.equal(c.n, 1);
  for (const r of got) assert.deepEqual(r, { value: { n: 1 }, ok: false });
});

test("an error other than a fallback still reaches the caller", async () => {
  await assert.rejects(cachedIfOk("t:error", 300, async () => { throw new Error("boom"); }), /boom/);
});
