#!/usr/bin/env -S npx tsx
// LTSBiology reference agent CLI. Run: npx tsx clients/reference-agent/index.ts --help
import { main } from "./src/cli";

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`fatal: ${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; },
);
