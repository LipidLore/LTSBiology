#!/usr/bin/env node
// Deployment policy lint (A19): static checks that keep the Free-tier / no-secrets / no-D1 guarantees from regressing.
// Dependency-free; exits 1 on any violation. Run in CI and before every deploy.
import fs from "node:fs";

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
const errors = [];
const must = (cond, msg) => { if (!cond) errors.push(msg); };

const cfgRaw = read("cloudflare.config.ts");
const cfg = cfgRaw.replace(/\/\/.*$/gm, ""); // comments ignored
must(cfg.length > 0, "cloudflare.config.ts missing");
must(/name:\s*"ltsbiology"/.test(cfg), 'worker name must be "ltsbiology"');
must(!/bindings\.(d1|kv|r2|queue|durableObject|hyperdrive|vectorize|ai|browser|images)\s*\(/.test(cfg), "no D1/KV/R2/Queue/DO/AI bindings allowed: Supabase Postgres is the only data store");
must(!/domains\s*:|triggers\.fetch\s*\(/.test(cfg), "no custom domain / route is authorised (workers.dev only)");
must(/workersDev:\s*true/.test(cfg), "workersDev must be true");
const secrets = [...cfg.matchAll(/(\w+):\s*bindings\.secret\(\)/g)].map((m) => m[1]);
for (const s of ["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "ADMIN_EMAIL"]) must(secrets.includes(s), `secret ${s} must be declared with bindings.secret()`);
must(!/eyJ[A-Za-z0-9_-]{10,}|sb_secret_/.test(cfg), "cloudflare.config.ts must not contain key material");
const crons = [...cfg.matchAll(/triggers\.scheduled\(\{\s*schedule:\s*"([^"]+)"/g)].map((m) => m[1]);
const cron = read("worker/cron.ts");
for (const c of crons) must(cron.includes(`"${c}"`), `cron "${c}" in cloudflare.config.ts is not handled in worker/cron.ts`);
must(crons.length >= 1 && crons.length <= 5, "Workers Free allows 1..5 cron triggers");

const env = read(".env.example");
for (const k of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "LTSBIOLOGY_PUBLIC_URL", "ADMIN_EMAIL"]) must(new RegExp(`^${k}=`, "m").test(env), `.env.example must define ${k}`);
for (const line of env.split("\n")) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (m && m[2] && !/^(<.*>|https:\/\/<.*>.*|https:\/\/.*\.invalid.*|)$/.test(m[2].trim())) errors.push(`.env.example ${m[1]} must be a placeholder (<...>) or empty`);
}

for (const f of fs.existsSync(".github/workflows") ? fs.readdirSync(".github/workflows") : []) {
  const w = read(`.github/workflows/${f}`);
  if (f === "release.yml") {
    must(!/pull_request(?:_target)?\s*:/.test(w), "release must not run on pull requests");
    must(/branches:\s*\[security\/hardening-dec02, main\]/.test(w), "release restricted to trusted branches");
    must(!/supabase\s+db\s+push/.test(w), "release must not migrate the database");
    const refs = [...w.matchAll(/\$\{\{\s*secrets\.([A-Z_]+)\s*\}\}/g)].map(m => m[1]);
    must(refs.every(x => ["CLOUDFLARE_API_TOKEN","CLOUDFLARE_ACCOUNT_ID"].includes(x)), "release must only use scoped Cloudflare credentials");
    continue;
  }
  must(!/\$\{\{\s*secrets\.(?!GITHUB_TOKEN)/.test(w), `${f}: workflows must not use repository secrets (CI has no deploy secrets)`);
  must(!/wrangler\s+(deploy|publish)|vinext-cloudflare\s+deploy|supabase\s+db\s+push/.test(w), `${f}: CI must not deploy or migrate`);
}

if (errors.length) { for (const e of errors) console.error("POLICY-LINT:", e); process.exit(1); }
console.log("policy-lint: OK");
