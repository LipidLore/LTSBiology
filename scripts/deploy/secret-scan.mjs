#!/usr/bin/env node
// Secret scan (A19): scans every git-tracked text file for credential patterns. Exit 1 on any finding.
// Offline, dependency-free. Findings print file:line and the rule name only, never the matched value.
// Usage: node scripts/deploy/secret-scan.mjs [--staged]
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const RULES = [
  ["private-key-block", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ["jwt (supabase legacy key)", /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}\b/],
  ["supabase-secret-key", /\bsb_secret_[A-Za-z0-9_-]{16,}/],
  ["supabase-access-token", /\bsbp_[a-f0-9]{30,}\b/],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["cloudflare-api-token-assignment", /CLOUDFLARE_API_TOKEN\s*[:=]\s*["']?[A-Za-z0-9_-]{30,}/],
  ["postgres-url-with-password", /\bpostgres(?:ql)?:\/\/[^\s:@/]+:(?!\[?(?:YOUR|PASSWORD|<|\$|\{|\*+))[^\s@/]{6,}@(?!(?:127\.0\.0\.1|localhost|[a-z0-9.-]+\.(?:example|invalid|test))\b)/i],
  ["secret-assignment", /(?:SERVICE_ROLE_KEY|DB_PASSWORD|DATABASE_PASSWORD|ADMIN_PASSWORD|API_SECRET)\s*[:=]\s*["']?(?!["']?(?:$|<|\$|\{|\.\.\.|your|change|placeholder|xxx|REPLACE))[A-Za-z0-9_\-./+]{16,}/i],
];
const SKIP_FILE = /(^|\/)(package-lock\.json|.*\.(png|jpe?g|gif|ico|webp|woff2?|gz|zip|pdf|lock))$/;

const files = execFileSync("git", ["ls-files", ...(process.argv.includes("--staged") ? ["--cached"] : [])], { encoding: "utf8" })
  .split("\n").filter((f) => f && !SKIP_FILE.test(f));
let findings = 0;
for (const f of files) {
  let text;
  try { if (fs.statSync(f).size > 2_000_000) continue; text = fs.readFileSync(f, "utf8"); } catch { continue; }
  if (text.includes("\0")) continue;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (line.length > 5000) return;
    for (const [name, re] of RULES) if (re.test(line) && !/secret-scan:allow/.test(line)) { findings++; console.error(`SECRET-SCAN: ${f}:${i + 1} matches rule "${name}"`); }
  });
}
if (findings) { console.error(`secret-scan: ${findings} finding(s). Remove the value, rotate the credential, and rewrite history if it was pushed.`); process.exit(1); }
console.log(`secret-scan: ${files.length} tracked files scanned, 0 findings.`);
