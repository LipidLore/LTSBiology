#!/usr/bin/env node
// A19: translate the typed Cloudflare build output (`npm run build:vinext` -> .cloudflare/output/v0/workers/default/
// worker.config.json, generated from cloudflare.config.ts) into a wrangler.json next to it, so the Worker can be
// deployed with the operator's `wrangler` login:
//   npm run build:vinext && node scripts/deploy/wrangler-from-build.mjs && npx wrangler deploy -c .cloudflare/output/v0/workers/default/wrangler.json
// Only plain-text bindings become `vars`; secret bindings are listed by name (values are set with `wrangler secret put`
// and kept across deploys). The output directory is git-ignored and rebuilt by every build: nothing here is committed.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const dir = ".cloudflare/output/v0/workers/default";
const cfgPath = join(dir, "worker.config.json");
if (!existsSync(cfgPath)) { console.error(`wrangler-from-build: ${cfgPath} missing, run npm run build:vinext first`); process.exit(1); }
const c = JSON.parse(readFileSync(cfgPath, "utf8"));

const vars = {}, secrets = [];
let assetsBinding = null;
for (const [name, b] of Object.entries(c.env ?? {})) {
  if (b.type === "text") vars[name] = b.value;
  else if (b.type === "secret") secrets.push(name);
  else if (b.type === "assets") assetsBinding = name;
  else { console.error(`wrangler-from-build: unsupported binding type ${b.type} (${name}): Workers Free policy allows text, secret and assets only`); process.exit(1); }
}

const w = {
  $schema: "../../../../../node_modules/wrangler/config-schema.json",
  name: c.name,
  main: `bundle/${c.manifest?.mainModule ?? "index.js"}`,
  compatibility_date: c.compatibilityDate,
  compatibility_flags: c.compatibilityFlags ?? [],
  workers_dev: c.workersDev !== false,
  preview_urls: false,
  no_bundle: true,
  find_additional_modules: true,
  base_dir: "bundle",
  rules: [{ type: "ESModule", globs: ["**/*.js"], fallthrough: false }],
  upload_source_maps: false,
  assets: {
    directory: "assets",
    ...(assetsBinding ? { binding: assetsBinding } : {}),
    html_handling: c.assets?.htmlHandling ?? "none",
    not_found_handling: c.assets?.notFoundHandling ?? "none",
    ...(c.assets?.runWorkerFirst ? { run_worker_first: c.assets.runWorkerFirst } : {}),
  },
  triggers: { crons: (c.triggers ?? []).filter((t) => t.type === "scheduled").map((t) => t.schedule) },
  observability: { enabled: c.observability?.enabled ?? false, head_sampling_rate: c.observability?.headSamplingRate ?? 1 },
  vars,
};
writeFileSync(join(dir, "wrangler.json"), JSON.stringify(w, null, 2) + "\n");
console.log(`wrangler-from-build: wrote ${join(dir, "wrangler.json")} (${Object.keys(vars).length} vars; secrets expected: ${secrets.join(", ")})`);
