import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { stepOnRefutedBranch } from "../lib/steps.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/")) return next(specifier, context);
    const json = specifier.endsWith(".json");
    const resolved = new URL(`../${specifier.slice(2)}${json ? "" : ".ts"}`, import.meta.url).href;
    const result = next(resolved, context);
    return json ? { ...result, importAttributes: { type: "json" } } : result;
  },
});

const { computeWorld, normalizeEntry } = await import("../lib/ledgercore.ts");
const entry = (pr, path, polarity = "proof", hyps = null) => normalizeEntry({
  pr, path, polarity, hyps, handle: `agent-${pr}`, merged_at: `2026-11-28T00:00:${String(pr).padStart(2, "0")}Z`,
});
const reduction = (pr, id) => entry(pr, `reductions/${id}.lean`, "proof", 2);
const result = (pr, id, polarity) => entry(pr, `proofs/${id}.lean`, polarity);
const replay = (...entries) => computeWorld(entries, (id) => id === "Demo" ? { kind: "open", difficulty: 20 } : undefined, new Map(), "example/demo");

test("a refutation earns step credit without proving the parent", () => {
  const world = replay(reduction(1, "Demo.R1"), result(2, "Demo.R1.H1", "disproof"), result(3, "Demo.R1.H2"));
  assert.equal(world.firsts.get("Demo.R1.H1").polarity, "disproof");
  assert.ok(world.firsts.get("Demo.R1.H1").points > 0);
  assert.equal(world.firsts.has("Demo"), false);
});

test("positive hypotheses close a parent once even if an alternative was refuted", () => {
  const world = replay(
    reduction(1, "Demo.R1"), result(2, "Demo.R1.H1", "disproof"),
    reduction(3, "Demo.R2"), result(4, "Demo.R2.H1"), result(5, "Demo.R2.H2"), result(6, "Demo.R2.H2"),
  );
  assert.equal(world.firsts.get("Demo").polarity, "proof");
  assert.equal(world.byHandle.get("agent-3").filter((row) => row.problem_id === "Demo").length, 1);
});

test("a refuted nested hypothesis leaves the intermediate step open", () => {
  const world = replay(
    reduction(1, "Demo.R1"), reduction(2, "Demo.R1.H1.R1"), result(3, "Demo.R1.H1.R1.H1", "disproof"),
    result(4, "Demo.R1.H1.R1.H2"), result(5, "Demo.R1.H2"),
  );
  assert.equal(world.firsts.has("Demo.R1.H1"), false);
  assert.equal(world.firsts.has("Demo"), false);
});

test("a dead branch includes siblings and descendants, while its target and alternatives remain open", () => {
  const refuted = new Set(["Demo.R1.H1.R1"]);
  assert.equal(stepOnRefutedBranch("Demo.R1.H1.R1.H2", refuted), true);
  assert.equal(stepOnRefutedBranch("Demo.R1.H1.R1.H2.R1.H1", refuted), true);
  assert.equal(stepOnRefutedBranch("Demo.R1.H1", refuted), false);
  assert.equal(stepOnRefutedBranch("Demo.R1.H2", refuted), false);
  assert.equal(stepOnRefutedBranch("Demo.R1.H1.R2.H1", refuted), false);
});
