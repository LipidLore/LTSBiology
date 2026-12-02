// A17 static repository security audit. Run: npx tsx tests/unit/A17/static.audit.ts
// Offline. Reads git-tracked files only; prints file:line + rule names, never matched secret values.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findSecrets } from "../../../lib/security/redact";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
process.chdir(ROOT);
let pass = 0, fails = 0;
const advisories: string[] = [];
const t = (n: string, c: boolean, info?: unknown) => {
  if (c) pass++;
  else { fails++; console.log("FAIL", n, info !== undefined ? JSON.stringify(info).slice(0, 800) : ""); }
};

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
const BINARY = /\.(png|jpe?g|gif|ico|webp|woff2?|gz|zip|pdf|lock|wasm)$/i;
const read = (f: string): string | null => {
  try {
    if (fs.statSync(f).size > 2_000_000) return null;
    const s = fs.readFileSync(f, "utf8");
    return s.includes("\0") ? null : s;
  } catch { return null; }
};
const under = (dirs: string[], exts = /\.(ts|tsx|js|jsx|mjs)$/) => tracked.filter((f) => dirs.some((d) => f.startsWith(d + "/")) && exts.test(f));

// ------------------------------------------------------------------ 1. secrets
// A finding on a line that is an obvious fixture/placeholder (FAKE, <password>, [YOUR-PASSWORD], example/test hosts,
// 127.0.0.1, a run of one repeated character …) is not a real credential: it is counted separately and reported.
const PLACEHOLDER = /FAKE|fake|placeholder|PLACEHOLDER|dummy|nope|<[a-z-]+>|\[YOUR-|\$\{|127\.0\.0\.1|localhost|\.example\b|\.invalid\b|\.test\b|fixture|([A-Za-z0-9])\1{15,}/;
const isPlaceholder = (line: string) => PLACEHOLDER.test(line);
const placeholderFindings: string[] = [];
{
  let out = "";
  let code = 0;
  try { out = execFileSync("node", ["scripts/deploy/secret-scan.mjs"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { code = 1; out = String((e as { stderr?: string }).stderr ?? e); }
  const scanHits = out.split("\n").map((l) => /^SECRET-SCAN: (.+):(\d+) matches rule "(.+)"$/.exec(l)).filter((m): m is RegExpExecArray => !!m);
  const realScanHits = scanHits.filter((m) => !isPlaceholder((read(m[1]) ?? "").split("\n")[Number(m[2]) - 1] ?? ""));
  t("scripts/deploy/secret-scan.mjs: 0 real (non-placeholder) findings", realScanHits.length === 0, realScanHits.map((m) => `${m[1]}:${m[2]} ${m[3]}`));
  if (code !== 0) {
    const files = [...new Set(scanHits.map((m) => m[1]))];
    advisories.push(`scripts/deploy/secret-scan.mjs exits 1 on fake fixture values (all placeholders) in: ${files.join(", ")}. Owners must mark them "// secret-scan:allow" or shorten them, otherwise the A19 deploy gate fails`);
  }

  // Extra value patterns (A17): API keys, invite codes, LLM provider keys, bearer tokens, JWTs … in every tracked text file.
  const findings: string[] = [];
  for (const f of tracked) {
    if (BINARY.test(f) || f === "package-lock.json") continue;
    const s = read(f);
    if (s === null) continue;
    s.split("\n").forEach((line, i) => {
      if (line.length > 5000 || /secret-scan:allow/.test(line)) return;
      // Field-name rule is for payloads, not source code: only value patterns here.
      const hits = findSecrets(line).filter((h) => h !== "forbidden-field");
      if (!hits.length) return;
      (isPlaceholder(line) ? placeholderFindings : findings).push(`${f}:${i + 1} ${hits.join(",")}`);
    });
  }
  t("0 hardcoded real secret values across tracked files (A17 extra rules)", findings.length === 0, findings.slice(0, 20));
  console.log(`info: ${placeholderFindings.length} placeholder/fixture credential-shaped strings in tracked files (not secrets)`);

  const envFiles = tracked.filter((f) => /(^|\/)\.env(\.|$)/.test(f) && !f.endsWith(".env.example"));
  t("no .env files tracked (only .env.example)", envFiles.length === 0, envFiles);
  t("no secrets file tracked", !tracked.some((f) => /ltsbiology-secrets/.test(f)));
  const gi = read(".gitignore") ?? "";
  t(".gitignore ignores .env* and .ltsbiology-secrets*", /^\.env\*?$/m.test(gi) && /\.ltsbiology-secrets/.test(gi));
  const example = read(".env.example");
  if (example !== null) {
    const bad = example.split("\n").filter((l) => findSecrets(l).some((h) => h !== "forbidden-field") && !isPlaceholder(l));
    t(".env.example has placeholders only", bad.length === 0, bad.length);
  }

  // History: every line ever added on any branch, same rules.
  const histFindings: string[] = [];
  let histPlaceholders = 0;
  try {
    const log = execFileSync("git", ["log", "--all", "-p", "--no-color", "--no-ext-diff", "-U0", "--", ".", ":(exclude)package-lock.json", ":(exclude)*.png", ":(exclude)*.jpg", ":(exclude)*.gz", ":(exclude)*.ico"], { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
    let file = "";
    let commit = "";
    for (const line of log.split("\n")) {
      if (line.startsWith("commit ")) commit = line.slice(7, 19);
      else if (line.startsWith("+++ b/")) file = line.slice(6);
      else if (line.startsWith("+") && !line.startsWith("+++") && line.length < 5000 && !/secret-scan:allow/.test(line)) {
        const hits = findSecrets(line).filter((h) => h !== "forbidden-field");
        if (!hits.length) continue;
        if (isPlaceholder(line)) histPlaceholders++;
        else histFindings.push(`${commit} ${file} ${hits.join(",")}`);
      }
    }
    t("0 real secret values in git history (all branches)", histFindings.length === 0, histFindings.slice(0, 20));
    console.log(`info: git history scanned, ${histPlaceholders} placeholder lines ignored`);
  } catch (e) {
    t("git history scan ran", false, String(e).slice(0, 200));
  }
}

// ------------------------------------------------------------------ 1b. built bundles (when a build output exists)
{
  const outDirs = ["dist", ".vinext", ".cloudflare/output", "/workspace/LTSBiology/dist"].filter((d) => fs.existsSync(d));
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  let scanned = 0;
  const bundleHits: string[] = [];
  for (const d of outDirs) {
    for (const f of walk(d)) {
      if (!/\.(m?js|html|json|txt|css|map)$/.test(f)) continue;
      const s = read(f);
      if (s === null) continue;
      scanned++;
      const hits = findSecrets(s).filter((h) => h !== "forbidden-field" && h !== "bearer-token");
      if (hits.length) bundleHits.push(`${f} ${hits.join(",")}`);
      if (/[\\/]client[\\/]/.test(f) && /sb_secret_[A-Za-z0-9_-]{16,}|"role"\s*:\s*"service_role"/.test(s)) bundleHits.push(`${f} service key in client asset`);
    }
  }
  if (outDirs.length) {
    t(`0 secrets in build output (${scanned} files in ${outDirs.join(", ")})`, bundleHits.length === 0, bundleHits.slice(0, 10));
    console.log(`info: bundle scan: ${scanned} built files in ${outDirs.join(", ")}, ${bundleHits.length} findings`);
  }
  else console.log("info: no build output present; bundle scan skipped (run after `npm run build:vinext`)");
}

// ------------------------------------------------------------------ 2. dangerous sinks
{
  const SINKS: [string, RegExp][] = [
    ["dangerouslySetInnerHTML", /dangerouslySetInnerHTML/],
    ["innerHTML", /\.innerHTML\b|\bouterHTML\b|insertAdjacentHTML/],
    ["eval(", /(^|[^\w.])eval\s*\(/],
    ["new Function(", /new\s+Function\s*\(/],
    ["document.write", /document\.write(?:ln)?\s*\(/],
    ["string setTimeout", /setTimeout\s*\(\s*["'`]/],
  ];
  const hits: string[] = [];
  for (const f of under(["app", "components", "lib"])) {
    const s = read(f) ?? "";
    s.split("\n").forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, "");
      for (const [n, re] of SINKS) if (re.test(code)) hits.push(`${f}:${i + 1} ${n}`);
    });
  }
  t("0 raw-HTML / eval sinks in app/, components/, lib/", hits.length === 0, hits);

  const rawHtmlHref = under(["app", "components"]).filter((f) => /href=\{`javascript:|href="javascript:/.test(read(f) ?? ""));
  t("0 javascript: hrefs in UI", rawHtmlHref.length === 0, rawHtmlHref);
}

// ------------------------------------------------------------------ 3. client bundles never touch server secrets
{
  const clientFiles = under(["app", "components", "lib"]).filter((f) => /^\s*["']use client["']/.test(read(f) ?? ""));
  t("found 'use client' files to audit", clientFiles.length > 0, clientFiles.length);
  const SERVER_ONLY = /SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEY|SUPABASE_JWT_SECRET|service_role|sb_secret_|LTSB_IP_SALT|OMA_IP_SALT|process\.env\.(?!NEXT_PUBLIC_)/;
  const SERVER_MODULE = /from\s+["'](?:@\/|(?:\.\.?\/)+)(?:lib\/)?(?:db|auth|admin|security|contributions|proposals|voting|desk)(?:\/[^"']*)?["']/;
  const bad: string[] = [];
  const visit = (f: string, seen: Set<string>, chain: string[]) => {
    if (seen.has(f)) return;
    seen.add(f);
    const s = read(f) ?? "";
    if (SERVER_ONLY.test(s)) bad.push(`${chain.concat(f).join(" -> ")}: server secret reference`);
    if (SERVER_MODULE.test(s) && chain.length === 0) bad.push(`${f}: imports a server-only module`);
    for (const m of s.matchAll(/from\s+["']((?:@\/|\.\.?\/)[^"']+)["']/g)) {
      const spec = m[1];
      const base = spec.startsWith("@/") ? path.join(ROOT, spec.slice(2)) : path.resolve(path.dirname(path.join(ROOT, f)), spec);
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        const rel = path.relative(ROOT, cand);
        if (tracked.includes(rel) && /\.(ts|tsx)$/.test(rel)) { visit(rel, seen, chain.concat(f)); break; }
      }
    }
  };
  for (const f of clientFiles) visit(f, new Set(), []);
  t("0 service-role / secret references reachable from 'use client' files (transitive)", bad.length === 0, bad);
  const pubPages = under(["app"]).filter((f) => /NEXT_PUBLIC_[A-Z_]*(SECRET|SERVICE)/.test(read(f) ?? ""));
  t("no NEXT_PUBLIC_* secret variables", pubPages.length === 0, pubPages);
}

// ------------------------------------------------------------------ 4. route authorisation
const routeFiles = tracked.filter((f) => /^app\/api\/v1\/.*\/route\.ts$/.test(f));
const methodsOf = (s: string) => [...s.matchAll(/export\s+(?:const|async\s+function)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
const helperSource = (s: string) => {
  // Follow `import { x } from "@/lib/..."` helpers that wrap adminRoute/apiRoute (e.g. agentStatusRoute).
  let extra = "";
  for (const m of s.matchAll(/from\s+["']@\/(lib\/[^"']+)["']/g)) {
    for (const cand of [`${m[1]}.ts`, `${m[1]}/index.ts`]) if (fs.existsSync(cand)) extra += read(cand) ?? "";
  }
  return extra;
};
{
  t("route inventory non-empty", routeFiles.length >= 40, routeFiles.length);
  const admin = routeFiles.filter((f) => f.startsWith("app/api/v1/admin/"));
  const badAdmin: string[] = [];
  for (const f of admin) {
    const s = read(f) ?? "";
    const direct = /\badminRoute\s*[<(]/.test(s) || /\brequireAdmin\b|\bauthenticateAdmin\b|\badminAuthenticator\b/.test(s);
    const viaHelper = !direct && /\badminRoute\s*[<(]/.test(helperSource(s));
    if (!direct && !viaHelper) badAdmin.push(f);
    if (/allowCookie\s*:\s*true/.test(s)) badAdmin.push(`${f}: accepts cookies`);
  }
  t(`every admin route (${admin.length}) goes through adminRoute/requireAdmin`, admin.length >= 20 && badAdmin.length === 0, badAdmin);
  t("lib/admin/route.ts adminRoute uses requireAdmin with allowCookie:false", /requireAdmin\(req, \{[^}]*allowCookie: false/.test(read("lib/admin/route.ts") ?? ""));

  // Non-admin write routes: requireAgent/authenticateAgent, except the documented public registration endpoint.
  const PUBLIC_WRITE_ALLOW = new Map([["app/api/v1/agents/register/route.ts", /enforceRegistrationLimit/]]);
  const badWrite: string[] = [];
  const unwrapped: string[] = [];
  for (const f of routeFiles) {
    const s = read(f) ?? "";
    const writes = methodsOf(s).filter((m) => m !== "GET");
    if (!/\b(apiRoute|adminRoute)\s*[<(]/.test(s + helperSource(s))) unwrapped.push(f);
    if (!writes.length || f.startsWith("app/api/v1/admin/")) continue;
    const allow = PUBLIC_WRITE_ALLOW.get(f);
    if (allow) { if (!allow.test(s)) badWrite.push(`${f}: public write without its limiter`); continue; }
    if (!/authenticate:\s*(?:authenticateAgent|requireAgent)\b/.test(s)) badWrite.push(`${f} (${writes.join(",")})`);
    if (!/rateLimit:\s*agentRateLimit\b/.test(s)) badWrite.push(`${f}: no agentRateLimit`);
  }
  t("every non-admin write route requires authenticateAgent + agentRateLimit (register: public + IP limit)", badWrite.length === 0, badWrite);
  t("every /api/v1 route handler is wrapped by apiRoute/adminRoute", unwrapped.length === 0, unwrapped);

  const otherRoutes = tracked.filter((f) => /^app\/.*\/route\.ts$/.test(f) && !f.startsWith("app/api/"));
  const otherWrites = otherRoutes.filter((f) => methodsOf(read(f) ?? "").some((m) => m !== "GET"));
  t("no write methods outside /api/v1 (text/OpenAPI routes are GET only)", otherWrites.length === 0, otherWrites);
  const serverActions = under(["app", "components", "lib"]).filter((f) => /^\s*["']use server["']/m.test(read(f) ?? ""));
  t("no unauthenticated server actions ('use server')", serverActions.length === 0, serverActions);
}

// ------------------------------------------------------------------ 5. admin UI: noindex, no signup
{
  const layout = read("app/admin/layout.tsx") ?? "";
  t("app/admin layout sets robots noindex/nofollow", /robots:\s*\{[^}]*index:\s*false[^}]*follow:\s*false/.test(layout));
  const adminUi = tracked.filter((f) => /^(app\/admin|components\/admin)\//.test(f) && /\.(tsx?|css)$/.test(f));
  const stripComments = (x: string) => x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const signup = adminUi.filter((f) => /\/signup\b|signUp\s*\(|<form[^>]*sign[- ]?up|>\s*sign[- ]?up\s*</i.test(stripComments(read(f) ?? "")));
  t("zero public signup UI / calls in admin console", signup.length === 0, signup);
  const sb = read("components/admin/supabaseAuth.ts") ?? "";
  t("admin browser auth uses only token/factor/verify/logout endpoints", !/signup|admin\/users|service_role/i.test(sb));
  const page = read("app/admin/page.tsx") ?? "";
  t("admin page refuses to pass a secret/service_role key to the browser", /sb_secret_/.test(page) && /service_role/.test(page));
  const robots = tracked.find((f) => /^app\/robots\.(ts|txt)$/.test(f) || f === "public/robots.txt");
  if (robots) {
    const r = read(robots) ?? "";
    if (!/\/admin/.test(r)) advisories.push(`${robots}: does not disallow /admin (page already sends noindex; optional hardening, owner A11/A19)`);
  }
}

// ------------------------------------------------------------------ 6. privacy + LLM keys
{
  const LLM_KEY_FIELD = /["'](?:llm_api_key|openai_api_key|anthropic_api_key|model_api_key|api_key_for_model)["']/i;
  const collects = under(["app", "lib", "components"]).filter((f) => LLM_KEY_FIELD.test(read(f) ?? ""));
  t("platform never collects an LLM API key (no such request field)", collects.length === 0, collects);
  const sqlFiles = tracked.filter((f) => f.startsWith("supabase/migrations/") && f.endsWith(".sql"));
  const sql = sqlFiles.map((f) => read(f) ?? "").join("\n");
  t("no raw IP column in schema (inet/ip_address)", !/\b(inet|ip_address|remote_addr|client_ip)\b/i.test(sql.replace(/--.*$/gm, "")));
  t("no e-mail column outside admin_users in schema", !/\bemail\b/i.test(sql.replace(/--.*$/gm, "").replace(/create table if not exists public\.admin_users[\s\S]*?\);/i, "")));
  t("security migration revokes anon/authenticated on tables + functions", /revoke all on all tables in schema public from public, anon, authenticated/.test(sql) && /revoke execute on all functions in schema public from public, anon, authenticated/.test(sql));
  t("security migration enables RLS on every table and drops all policies", /enable row level security/.test(sql) && /drop policy if exists/.test(sql));
  const grantsToAnon = sql.split("\n").filter((l) => /^\s*grant\b/i.test(l) && /\b(anon|authenticated|public)\b/i.test(l.replace(/schema public/gi, "")));
  t("0 GRANT statements to anon/authenticated/PUBLIC in migrations", grantsToAnon.length === 0, grantsToAnon);
  const definer = [...sql.matchAll(/create or replace function[\s\S]*?\$\$;/gi)].map((m) => m[0]).filter((fn) => /security definer/i.test(fn) && !/set search_path/i.test(fn));
  t("every SECURITY DEFINER function pins search_path", definer.length === 0, definer.map((d) => d.slice(0, 80)));
  const cookies = under(["app", "components", "lib"]).filter((f) => /document\.cookie|cookies\(\)\.set|set-cookie/i.test(read(f) ?? ""));
  t("no tracking cookies set by the app", cookies.length === 0, cookies);
  const trackers = under(["app", "components"], /\.(tsx?|css)$/).filter((f) => /googletagmanager|google-analytics|plausible|segment\.com|hotjar|facebook\.net|clarity\.ms/i.test(read(f) ?? ""));
  t("no third-party trackers", trackers.length === 0, trackers);
  const rl = read("lib/auth/rateLimit.ts") ?? "";
  t("rate limiter hashes anon IPs before the database", /key\.startsWith\("anon:"\)[\s\S]*hashIp/.test(rl));
}

// ------------------------------------------------------------------ 7. A17 wiring present
{
  const hooks = read("lib/api/hooks.ts") ?? "";
  t("lib/api/hooks.ts default limiter is Postgres-backed", /let current: RateLimitHook = defaultRateLimit/.test(hooks) && /postgresRateLimiter/.test(hooks));
  const entry = read("worker/entry.ts") ?? "";
  if (!/applySecurityHeaders/.test(entry)) advisories.push("worker/entry.ts (A19) does not yet call applySecurityHeaders from lib/security/headers.ts: production still sends the weaker legacy header set (see Remaining blockers)");
  for (const f of ["SECURITY.md", "docs/security/THREAT_MODEL.md", "docs/security/AUDIT_CHECKLIST.md", "docs/security/BIOSAFETY_POLICY.md", "docs/security/PRIVACY.md", "docs/security/vote_ring_detection.sql"]) t(`${f} exists`, fs.existsSync(f));
}

// ------------------------------------------------------------------ 8. advisory: free text that becomes public without the pre-screen
{
  const voting = read("lib/voting/service.ts") ?? "";
  if (!/screen(?:Contribution|Public)Text|prescreenText/.test(voting)) advisories.push("lib/voting/service.ts castVote: public vote rationales (v_public_votes.rationale) are not passed through the biosafety/PII pre-screen");
  const reg = read("app/api/v1/agents/register/route.ts") ?? "";
  if (!/screen(?:Contribution|Public)Text|prescreenText/.test(reg)) advisories.push("app/api/v1/agents/register/route.ts: public display_name/description are not passed through the PII pre-screen");
}

console.log(`A17 static audit: ${pass} passed, ${fails} failed`);
for (const a of advisories) console.log("ADVISORY", a);
process.exit(fails ? 1 : 0);
