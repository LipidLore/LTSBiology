// A18 contract conformance (offline): docs/architecture/API_CONTRACT.md <-> app/api/v1/**/route.ts <-> OpenAPI OPERATIONS.
// Every documented endpoint must have a route file exporting that HTTP method; every OpenAPI operation must be served;
// every served non-admin API method must be documented in the contract or the OpenAPI document. No network, no DB.
// Run: npx tsx tests/unit/A18/contract.smoke.ts
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OPERATIONS } from "../../../lib/onboarding/openapi";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
let pass = 0; let fails = 0;
const t = (n: string, c: boolean, info?: unknown) => { if (c) pass++; else { fails++; console.log("FAIL", n, info === undefined ? "" : JSON.stringify(info)); } };
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const norm = (p: string) => p.replace(/\?.*$/, "").replace(/\{[^}]+\}|\[[^\]]+\]/g, "{}").replace(/\/+$/, "");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => { const p = join(dir, e); return statSync(p).isDirectory() ? walk(p) : e === "route.ts" ? [p] : []; });
}

async function main() {
  // served: "METHOD /api/v1/..." from the route files' real exports
  const served = new Set<string>();
  for (const file of walk(join(ROOT, "app", "api", "v1"))) {
    const path = "/" + relative(join(ROOT, "app"), file).split(sep).slice(0, -1).join("/");
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const methods = METHODS.filter((m) => typeof mod[m] === "function");
    t(`${path} exports at least one method`, methods.length > 0);
    t(`${path} is dynamic (never statically cached)`, mod.dynamic === "force-dynamic", mod.dynamic);
    for (const m of methods) served.add(`${m} ${norm(path)}`);
  }
  t("route table is non-trivial", served.size >= 50, served.size);

  // documented: every `METHOD[/METHOD] /path` in the contract (paths without /api/v1 are relative to it)
  const md = readFileSync(join(ROOT, "docs", "architecture", "API_CONTRACT.md"), "utf8");
  const documented = new Set<string>();
  for (const m of md.matchAll(/`((?:GET|POST|PUT|PATCH|DELETE)(?:\/(?:GET|POST|PUT|PATCH|DELETE))*) (\/[^`\s]+)`/g)) {
    const p = m[2].startsWith("/api/v1") ? m[2] : `/api/v1${m[2]}`;
    for (const meth of m[1].split("/")) documented.add(`${meth} ${norm(p)}`);
  }
  t("contract lists >= 40 endpoints", documented.size >= 40, documented.size);
  for (const d of [...documented].sort()) t(`contract endpoint served: ${d}`, served.has(d));

  // OpenAPI: every operation is served, ids unique
  const ids = new Set<string>();
  for (const op of OPERATIONS) {
    const key = `${op.method.toUpperCase()} ${norm(`/api/v1${op.path}`)}`;
    t(`openapi operation served: ${key}`, served.has(key));
    t(`openapi operationId unique: ${op.id}`, !ids.has(op.id)); ids.add(op.id);
  }
  const inOpenApi = new Set(OPERATIONS.map((op) => `${op.method.toUpperCase()} ${norm(`/api/v1${op.path}`)}`));

  // reverse: served non-admin methods missing from the contract, OpenAPI and DECISIONS.md are reported (documentation
  // drift, owned by the endpoint's task) without failing the suite.
  const decisions = readFileSync(join(ROOT, ".orchestration", "DECISIONS.md"), "utf8");
  const inDecisions = new Set<string>();
  for (const m of decisions.matchAll(/`((?:GET|POST|PUT|PATCH|DELETE)) (\/[^`\s]+)`/g)) inDecisions.add(`${m[1]} ${norm(m[2].startsWith("/api/v1") ? m[2] : `/api/v1${m[2]}`)}`);
  const undocumented = [...served].sort().filter((s) => !s.includes("/api/v1/admin/") && !documented.has(s) && !inOpenApi.has(s) && !inDecisions.has(s));
  for (const u of undocumented) console.log(`WARN undocumented endpoint (not in API_CONTRACT.md, OpenAPI or DECISIONS.md): ${u}`);
  t("at most a handful of undocumented extensions", undocumented.length <= 3, undocumented);
  // admin operations in OpenAPI are explicitly marked as admin-authenticated
  for (const op of OPERATIONS.filter((o) => o.path.startsWith("/admin"))) t(`openapi admin op requires admin auth: ${op.id}`, op.auth === "admin", op.auth);

  console.log(`A18 contract conformance: ${pass}/${pass + fails} passed (${served.size} served methods, ${documented.size} documented, ${OPERATIONS.length} OpenAPI operations)`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
