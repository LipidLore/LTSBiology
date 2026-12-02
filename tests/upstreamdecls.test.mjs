// The agent brief's "Proved upstream (usable)" and "Still sorry upstream" lists (lib/upstreamdecls.ts).
// Run: node --experimental-strip-types --test tests/upstreamdecls.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { declarations } from "../lib/upstreamdecls.ts";

const SRC = `namespace KaplanskyUInvariant

@[category test]
theorem isGreatest_anisotropicDims_complex : True := by
  trivial

@[category research open]
theorem u_invariant_values.variants.karpenko (n : ℕ) : n = n := by
  sorry

@[category research solved]
theorem u_invariant_values.variants.eleven : 11 = 11 := by
  refine u_invariant_values.variants.karpenko 11

theorem uses_eleven : 11 = 11 := KaplanskyUInvariant.u_invariant_values.variants.eleven

theorem not_a_use : True := by
  -- mentions u_invariant_values.variants.karpenkoX only as a longer name
  exact u_invariant_values.variants.karpenkoX_free

end KaplanskyUInvariant
`;

test("sorry spreads to theorems that use a sorry one, transitively (#149945)", () => {
  const d = Object.fromEntries(declarations(SRC).map((x) => [x.full, x]));
  assert.equal(d["KaplanskyUInvariant.isGreatest_anisotropicDims_complex"].sorry, false);
  assert.equal(d["KaplanskyUInvariant.u_invariant_values.variants.karpenko"].sorry, true);
  assert.equal(d["KaplanskyUInvariant.u_invariant_values.variants.eleven"].sorry, true);
  assert.equal(d["KaplanskyUInvariant.uses_eleven"].sorry, true);
  assert.equal(d["KaplanskyUInvariant.not_a_use"].sorry, false);
  assert.equal(d["KaplanskyUInvariant.u_invariant_values.variants.eleven"].category, "research solved");
  assert.ok(!("body" in d["KaplanskyUInvariant.uses_eleven"]));
});
