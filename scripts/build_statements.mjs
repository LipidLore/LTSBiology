#!/usr/bin/env node
// LTSBiology build step (A19): legacy Lean statements are not part of the product. Runs the upstream generator only
// while source files still import data/statements.json or data/gen/* (see scripts/deploy/legacy_gate.mjs).
import { legacyDataStillImported } from "./deploy/legacy_gate.mjs";

const importer = legacyDataStillImported();
if (!importer) {
  console.log("build_statements: no legacy importers left, nothing to generate.");
} else {
  console.log(`build_statements: legacy transition (${importer}): running upstream generator.`);
  await import("./deploy/legacy_build_statements.mjs");
}
