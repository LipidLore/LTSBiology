// Shared by scripts/build_data.mjs and scripts/build_statements.mjs (A19).
// The upstream (math) build generated data/gen/*, data/statements.json and public/map-data.json before `vite build`.
// LTSBiology does not need them. Until the tasks that own the importers (A10: lib/*, app/*, components/*; A04: data/*)
// have removed every import of those files, the legacy generators still run so the build never breaks mid-migration.
// The moment no source file imports them any more, both entry scripts become no-ops: no legacy data/gen generation.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..");
const DIRS = ["app", "components", "lib", "worker", "tools", "types"];
const LEGACY_IMPORT = /["'](?:@\/|(?:\.\.?\/)+)?data\/(?:gen\/|statements\.json)|\/map-data\.json/;

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules" && !e.name.startsWith(".")) yield* walk(p); }
    else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) yield p;
  }
}

/** True when some source file still imports a file the legacy generators produce. */
export function legacyDataStillImported() {
  for (const d of DIRS) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) continue;
    for (const f of walk(abs)) {
      if (LEGACY_IMPORT.test(fs.readFileSync(f, "utf8"))) return path.relative(ROOT, f);
    }
  }
  return null;
}
