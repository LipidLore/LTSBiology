// Helper of tests/test_physics_parity.py: reads cases (JSON) on stdin, prints checkProposal's errors for each, as JSON.
// Run by the Python test: node --experimental-strip-types --no-warnings tests/physics_parity.mjs < cases.json
import { readFileSync } from "node:fs";
import { checkProposal } from "../lib/physics-core.ts";

const cases = JSON.parse(readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(cases.map((c) => checkProposal(c.obj, c.filename, c.author))));
