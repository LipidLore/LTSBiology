#!/usr/bin/env node
// LTSBiology build step (A19): no legacy math catalogue generation. Delegates to the upstream generator only while
// source files still import data/gen/* (see scripts/deploy/legacy_gate.mjs); otherwise a no-op.
import { legacyDataStillImported } from "./deploy/legacy_gate.mjs";

const importer = legacyDataStillImported();
if (!importer) {
  console.log("build_data: no data/gen importers left, nothing to generate.");
} else {
  console.log(`build_data: legacy transition, ${importer} still imports data/gen (removed by A10): running upstream generator.`);
  await import("./deploy/legacy_build_data.mjs");
}
