// The Auditor track counted from public review records (lib/auditcore.ts).
// Run: node --experimental-strip-types --no-warnings --test tests/auditors.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { auditors, aiFlags, isAiFlag, reportedBy } from "../lib/auditcore.ts";

const NIGHT = "Night audit of 29-30 Nov (AI reviewers; open to challenge, a maintainer can lift it): only N = 2, 3, 4.";
const src = () => ({
  community: {
    flagged: { a: { reporter: "alice", confirmed_by: ["bob", "carol"] } },
    known: { b: { reporter: "bob", confirmed_by: ["alice", "carol"] } },
    checked: { c: { reporter: "carol", confirmed_by: ["alice", "dave"] } },
  },
  settled: { d: { reporter: "alice", confirmed_by: ["bob", "alice"] } },
  maintainer: {
    flagged: { e: { reason: "Reported by @dave (issue 1), checked: off by one." }, f: { reason: NIGHT }, a: { reason: "Reported by @alice: same as the vote" } },
    known: { g: { reason: "Reported by @Alice (issue 2), checked: OEIS comment." } },
    confirmed: { h: { reason: "Reported by @erin: faithful and new." } },
  },
});

test("findings, checks and confirmations per person", () => {
  const rows = auditors(src(), (id) => ({ a: 30, d: 10, e: 7, g: 5 })[id] ?? 0);
  const by = Object.fromEntries(rows.map((r) => [r.handle.toLowerCase(), r]));
  // alice: flagged a (vote; the maintainer entry on a is the same finding), settled d, known g (case-insensitive handle)
  assert.deepEqual([by.alice.findings, by.alice.misstated, by.alice.settled, by.alice.known], [3, 1, 1, 1]);
  assert.equal(by.alice.stake, 30 + 10 + 5);
  // the reporter's own name in confirmed_by is not a confirmation
  assert.equal(by.alice.confirmations, 2);
  assert.equal(by.bob.confirmations, 2);
  assert.equal(by.carol.checks, 1);
  assert.equal(by.dave.findings, 1);
  assert.equal(by.erin.checks, 1);
  assert.equal(rows[0].handle.toLowerCase(), "alice");
});

test("AI night-audit flags credit nobody and are listed as awaiting a person", () => {
  assert.ok(isAiFlag(NIGHT));
  assert.ok(!isAiFlag("Reported by @dave (issue 1), checked"));
  const flags = aiFlags(src().maintainer);
  assert.deepEqual(flags.map((f) => f.id), ["f"]);
  const rows = auditors(src());
  assert.ok(!rows.some((r) => r.findings > 0 && r.handle === "f"));
});

test("extra findings (e.g. a red-team bounty) count once with the other sources", () => {
  const s = src();
  s.extra = [{ problem: "a", kind: "misstated", finder: "alice" }, { problem: "z", kind: "misstated", finder: "zed", confirmed_by: ["bob"] }];
  const by = Object.fromEntries(auditors(s).map((r) => [r.handle.toLowerCase(), r]));
  assert.equal(by.alice.findings, 3);
  assert.equal(by.zed.findings, 1);
  assert.equal(by.bob.confirmations, 3);
});

test("bad handles are ignored", () => {
  assert.equal(reportedBy("Reported by @-x"), "-x");
  const rows = auditors({ community: { flagged: { a: { reporter: "-x" }, b: { reporter: "<script>" } } }, settled: {}, maintainer: {} });
  assert.deepEqual(rows, []);
});

test("the repository's own files parse and give a consistent count", () => {
  const read = (p) => JSON.parse(fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
  const maintainer = read("content/open_review.json");
  const settled = read("data/settled_elsewhere/community_reports.json").entries ?? {};
  const rows = auditors({ community: read("content/community_review.json"), settled, maintainer });
  for (const r of rows) assert.equal(r.findings, r.misstated + r.known + r.settled);
  const flags = aiFlags(maintainer);
  for (const f of flags) assert.ok(isAiFlag(f.reason));
});
