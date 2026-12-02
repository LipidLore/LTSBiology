// Who may record a credit through /api/verdict (lib/verdictcaller.ts): only the merging workflows (OIDC) or a
// maintainer, with the full payload. An anonymous {"pr": N} records nothing, because GitHub's merged flag is also set on
// a pull request that only reuses the head of another one (#106527 and #32758 share 6ac702c). No network, no database.
// Run: node --experimental-strip-types --test tests/verdictcaller.test.mjs   (Node 22.6+)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { creditRefusal } from "../lib/verdictcaller.ts";

const anon = { maintainer: false, workflow: false };
const workflow = { maintainer: false, workflow: true };
const maintainer = { maintainer: true, workflow: false };
const full = { pr: 106527, oidc: "x.y.z", files: [{ filename: "proofs/A.lean", status: "added" }], merged: true };

test("an anonymous pull request number is refused, whatever GitHub would say about it", () => {
  for (const body of [{ pr: 106527 }, { pr: 32758, merged: true, base: "main" }, { pr: 1, files: [] }]) {
    const r = creditRefusal(body, body.pr, anon);
    assert.equal(r?.error, "trusted_caller_required");
    assert.equal(r?.why, "no_token");
  }
});

test("a full payload is refused without a verified token or the secret: claiming the fields is not enough", () => {
  assert.equal(creditRefusal(full, 106527, anon)?.why, "token_rejected");
  assert.equal(creditRefusal({ ...full, oidc: "" }, 106527, anon)?.why, "no_token");
  assert.equal(creditRefusal({ ...full, oidc: 42 }, 106527, anon)?.why, "no_token");
});

test("the merging workflows and a maintainer record credits with the full payload", () => {
  assert.equal(creditRefusal(full, 106527, workflow), null);
  assert.equal(creditRefusal({ ...full, oidc: undefined }, 106527, maintainer), null);
});

test("a trusted caller with an incomplete payload is refused, never sent to GitHub's description instead", () => {
  const { files, ...nofiles } = full;
  void files;
  assert.equal(creditRefusal(nofiles, 106527, workflow)?.why, "incomplete_payload");
  assert.equal(creditRefusal({ ...full, files: "proofs/A.lean" }, 106527, workflow)?.why, "incomplete_payload");
  // the number in the body must be the number checked (a string "106527" is not)
  assert.equal(creditRefusal({ ...full, pr: "106527" }, 106527, workflow)?.why, "incomplete_payload");
  assert.equal(creditRefusal(full, 32758, maintainer)?.why, "incomplete_payload");
});

test("the refusal stays retryable for tools/credit.sh (not one of its final errors)", () => {
  const credit = readFileSync(new URL("../tools/credit.sh", import.meta.url), "utf8");
  const finals = credit.match(/"error":"\(([^)]+)\)"/)?.[1].split("|") ?? [];
  assert.ok(finals.includes("bad_request"), "found credit.sh's list of final errors");
  assert.ok(!finals.includes("trusted_caller_required"));
  assert.ok(!finals.includes(creditRefusal({ pr: 1 }, 1, anon).error));
});

test("the route has no anonymous GitHub read left that could stand in for the trusted payload", () => {
  const route = readFileSync(new URL("../app/api/verdict/route.ts", import.meta.url), "utf8");
  assert.ok(!route.includes("api.github.com"), "no GitHub REST read of the pull request");
  assert.match(route, /creditRefusal\(b, n, \{ maintainer, workflow: Boolean\(claims\) \}\)/);
  assert.match(route, /if \(refusal\) return json\(refusal, 403\);/);
});
