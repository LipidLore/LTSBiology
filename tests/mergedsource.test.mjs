// The merged file a credit needs (lib/mergedsource.ts): GitHub's copy at the merge commit when GitHub answers, else the
// trusted credit workflow's copy, only when it hashes to the git blob id sent with it. No network, no database.
// Run: node --experimental-strip-types --test tests/mergedsource.test.mjs   (Node 22.6+)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { gitBlobSha, claimedSource, mergedSource } from "../lib/mergedsource.ts";

const hashObject = (text) => execFileSync("git", ["hash-object", "--stdin"], { input: text }).toString().trim();
const URL = "https://raw.githubusercontent.com/o/r/" + "a".repeat(40) + "/reductions/X.R1.lean";
const SRC = "theorem OMA.h1 : 1 + 1 = 2 := rfl\n-- ℕ, ≠ and a tab\there\n";

test("gitBlobSha is git's blob id (UTF-8 bytes, no trailing newline added)", async () => {
  for (const text of [SRC, "", "no newline at the end", "crlf\r\nline\r\n"]) assert.equal(await gitBlobSha(text), hashObject(text));
});

test("claimedSource: only a string that hashes to the blob id sent with it", async () => {
  const blob = hashObject(SRC);
  assert.deepEqual(await claimedSource({ source: SRC, sourceBlob: blob }), { source: SRC, blob });
  assert.equal(await claimedSource({ source: SRC + " ", sourceBlob: blob }), null);
  assert.equal(await claimedSource({ source: SRC, sourceBlob: blob.toUpperCase() }), null);
  assert.equal(await claimedSource({ source: SRC }), null);
  assert.equal(await claimedSource({ source: 1, sourceBlob: blob }), null);
  assert.equal(await claimedSource({}), null);
  assert.equal(await claimedSource(null), null);
});

const answer = (status, body = "") => async () => new Response(status === 200 ? body : "busy", { status });

test("mergedSource: GitHub's copy when it answers, and it wins over a different payload copy", async () => {
  const claimed = await claimedSource({ source: SRC, sourceBlob: hashObject(SRC) });
  assert.deepEqual(await mergedSource(URL, null, answer(200, "from github")), { ok: true, src: "from github", from: "github" });
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    assert.deepEqual(await mergedSource(URL, claimed, answer(200, "tampered")), { ok: true, src: "tampered", from: "github" });
    assert.deepEqual(await mergedSource(URL, claimed, answer(200, SRC)), { ok: true, src: SRC, from: "github" });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
});

test("mergedSource: GitHub refusing (429, 404 before the CDN has the commit, 5xx) or failing falls back to the payload copy", async () => {
  const claimed = await claimedSource({ source: SRC, sourceBlob: hashObject(SRC) });
  for (const status of [429, 404, 502]) {
    assert.deepEqual(await mergedSource(URL, claimed, answer(status)), { ok: true, src: SRC, from: "payload" });
    // Without one, the status for the retryable 503 github_unavailable, as before.
    assert.deepEqual(await mergedSource(URL, null, answer(status)), { ok: false, status });
  }
  const broken = async () => { throw new TypeError("network"); };
  assert.deepEqual(await mergedSource(URL, claimed, broken), { ok: true, src: SRC, from: "payload" });
  assert.deepEqual(await mergedSource(URL, null, broken), { ok: false, status: 0 });
});

test("mergedSource: a hanging GitHub is cut short when the payload has a copy", async () => {
  const claimed = await claimedSource({ source: SRC, sourceBlob: hashObject(SRC) });
  const seen = [];
  const hang = (url, init) => new Promise((_, reject) => {
    seen.push(init.cache);
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  });
  const started = Date.now();
  const keep = setInterval(() => {}, 1000); // AbortSignal.timeout's timer does not hold Node's event loop open
  try {
    assert.deepEqual(await mergedSource(URL, claimed, hang), { ok: true, src: SRC, from: "payload" });
  } finally {
    clearInterval(keep);
  }
  const took = Date.now() - started;
  assert.ok(took >= 2500 && took < 6000, `took ${took} ms`);
  assert.deepEqual(seen, ["no-store"]);
});
