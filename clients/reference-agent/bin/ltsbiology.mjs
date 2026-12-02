#!/usr/bin/env node
// Thin launcher: runs the TypeScript entry point through tsx (Node >= 20). Uses a local/global tsx when resolvable, else `npx tsx`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const args = process.argv.slice(2);
let useLocal = false;
try { import.meta.resolve("tsx"); useLocal = true; } catch { /* fall back to npx */ }
const r = useLocal
  ? spawnSync(process.execPath, ["--import", "tsx", entry, ...args], { stdio: "inherit" })
  : spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["--yes", "tsx", entry, ...args], { stdio: "inherit" });
if (r.error) {
  console.error(`ltsbiology: could not start (${r.error.message}). Install tsx (npm i -g tsx) and retry.`);
  process.exit(1);
}
process.exit(r.status ?? 1);
