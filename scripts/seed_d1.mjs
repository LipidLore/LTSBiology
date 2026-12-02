#!/usr/bin/env node
// Load data/gen/catalog.sql into the catalogue D1 database.
//   local (vite dev / preview running): node scripts/seed_d1.mjs --local http://localhost:3124
//     runs the whole file in batches (D1 caps one statement at 100 KB and one request at a few MB).
//   remote (Cloudflare D1 API; CLOUDFLARE_API_TOKEN, or a token injected by the network proxy):
//     node scripts/seed_d1.mjs --remote <account_id> <database_id> [--if-changed] [--part mo] [--full] [--dry-run]
//   --if-changed skips the import when the remote meta.version already equals data/gen/version.txt.
//   Remote imports are incremental (scripts/d1sync.mjs): only the rows that changed since the last import are
//   written, found by comparing content hashes with a manifest kept in D1. A full import (the whole file through
//   D1's import API, which also rebuilds the manifest) runs when there is no manifest yet, when the schema or the
//   importer changed, when the manifest and the tables disagree, or when most rows changed.
//   --full (or SEED_D1_FULL=1) forces the full import: the rollback switch. --dry-run only prints the plan.
import fs from "node:fs";
import crypto from "node:crypto";
import { splitStatements, sync } from "./d1sync.mjs";

const [mode, a, b] = process.argv.slice(2);
// --part mo loads data/gen/catalog-mo.sql (MathOverflow tables, version key version_mo); default: data/gen/catalog.sql.
const part = process.argv.includes("--part") ? process.argv[process.argv.indexOf("--part") + 1] : "core";
const sqlFile = part === "mo" ? "catalog-mo.sql" : "catalog.sql";
const versionFile = part === "mo" ? "version-mo.txt" : "version.txt";
const versionKey = part === "mo" ? "version_mo" : "version";
const sql = fs.readFileSync(new URL(`../data/gen/${sqlFile}`, import.meta.url), "utf8");
const forceFull = process.argv.includes("--full") || /^(1|true|yes)$/i.test(process.env.SEED_D1_FULL ?? "");
const dryRun = process.argv.includes("--dry-run");

const token = process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_API_TOKEN !== "proxy-injected" ? process.env.CLOUDFLARE_API_TOKEN : "proxy-injected";

if (mode === "--remote") {
  const api = `https://api.cloudflare.com/client/v4/accounts/${a}/d1/database/${b}`;
  // Retries network errors and 429/5xx answers: every statement the importer sends can be replayed.
  const call = async (path, body) => {
    for (let attempt = 1; ; attempt++) {
      let r, j;
      try {
        r = await fetch(api + path, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        j = await r.json().catch(() => ({}));
      } catch (e) {
        if (attempt >= 3) throw e;
      }
      if (r && r.ok && j.success !== false) return j.result;
      if (r && r.status !== 429 && r.status < 500) throw new Error(`${path} HTTP ${r.status} ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
      if (attempt >= 3) throw new Error(`${path} HTTP ${r?.status} ${JSON.stringify(j?.errors ?? j).slice(0, 300)}`);
      await new Promise((res) => setTimeout(res, 2000 * attempt));
    }
  };
  const version = fs.readFileSync(new URL(`../data/gen/${versionFile}`, import.meta.url), "utf8").trim();
  if (process.argv.includes("--if-changed")) {
    const cur = await call("/query", { sql: `SELECT v FROM meta WHERE k = '${versionKey}'` }).then((r) => r[0].results[0]?.v).catch(() => null);
    if (cur === version) { console.log(`remote D1 already at ${version}: nothing to import`); process.exit(0); }
    console.log(`remote D1 at ${cur ?? "(empty)"}, importing ${version}`);
  }
  // The whole file through D1's import API (upload, ingest, poll): no 100 KB per request limit, one bookmark.
  const importFull = async (stmts) => {
    const body = stmts.join("\n") + "\n";
    const etag = crypto.createHash("md5").update(body).digest("hex");
    const init = await call("/import", { action: "init", etag });
    // No upload URL: D1 already holds a file with this etag (an earlier import of the same SQL); ingest it again.
    if (init.upload_url) {
      const up = await fetch(init.upload_url, { method: "PUT", body });
      if (!up.ok) throw new Error(`upload HTTP ${up.status}`);
    }
    let st = await call("/import", { action: "ingest", etag, filename: init.filename });
    let bookmark = st.at_bookmark;
    for (let i = 0; st.status !== "complete" && st.status !== "error" && i < 200; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      if (!bookmark) {
        // Some ingest/poll answers carry no bookmark (large files): then watch the version row the SQL writes last.
        const v = await call("/query", { sql: `SELECT v FROM meta WHERE k = '${versionKey}'` }).then((r) => r[0].results[0]?.v).catch(() => null);
        if (v === version) { st = { status: "complete", result: { num_queries: "?" } }; break; }
        continue;
      }
      st = await call("/import", { action: "poll", current_bookmark: bookmark });
      if (/not currently importing/i.test(`${st.error ?? ""} ${JSON.stringify(st.messages ?? "")}`)) break;
      bookmark = st.at_bookmark ?? bookmark;
    }
    // "Not currently importing anything": the import already finished between two polls. Trust the version row.
    if (st.status !== "complete") {
      const v = await call("/query", { sql: `SELECT v FROM meta WHERE k = '${versionKey}'` }).then((r) => r[0].results[0]?.v).catch(() => null);
      if (v === version) st = { status: "complete", result: { num_queries: "?" } };
    }
    if (st.status !== "complete") throw new Error(`import ${st.status}: ${st.error ?? JSON.stringify(st.messages)}`);
    console.log(`imported ${st.result?.num_queries ?? "?"} statements; rows written: ${st.result?.meta?.rows_written ?? "?"}`);
    return Number(st.result?.meta?.rows_written) || 0;
  };
  const db = {
    query: (q, params = []) => call("/query", { sql: q, params }).then((r) => r[0].results),
    exec: (stmts) => call("/query", { sql: stmts.join("\n") }).then((r) => r.reduce((n, x) => n + (Number(x.meta?.rows_written) || 0), 0)),
    importFull,
  };
  const res = await sync(db, part, sql, { full: forceFull, dryRun, log: (m) => console.log(`${part}: ${m}`) });
  console.log(`${part}: ${dryRun ? "dry run, nothing written" : `${res.mode} import done (${version}); rows written: ${res.writes || "?"}`}`);
  process.exit(0);
}

const stmts = splitStatements(sql);
let url, headers = { "Content-Type": "application/json" };
if (mode === "--local") {
  const base = (a ?? "http://localhost:3124").replace(/\/$/, "") + "/cdn-cgi/local/explorer/api";
  const dbs = await (await fetch(`${base}/d1/database`)).json();
  const list = dbs.result ?? dbs;
  const db = list.find((d) => /catalog/i.test(d.name ?? d.binding ?? "")) ?? list[0];
  if (!db) throw new Error("no local D1 database: start vite dev or preview first");
  url = `${base}/d1/database/${db.uuid ?? db.id ?? db.database_id}/raw`;
} else {
  console.error("usage: seed_d1.mjs --local [base] | --remote <account_id> <database_id> [--if-changed] [--part mo] [--full] [--dry-run]");
  process.exit(2);
}
const MAX = 90_000; // bytes of SQL per request: the whole batch counts against the 100 KB limit
let batch = [], size = 0, done = 0;
async function flush() {
  if (!batch.length) return;
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ sql: batch.join("\n") }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.success !== false) break;
    if (attempt >= 4) throw new Error(`batch at ${done}: HTTP ${r.status} ${JSON.stringify(j.errors ?? j).slice(0, 400)}`);
    await new Promise((res) => setTimeout(res, 1000 * attempt));
  }
  done += batch.length; batch = []; size = 0;
  if (done % 5000 < batch.length || done === stmts.length) console.log(`${done}/${stmts.length} statements`);
}
for (const s of stmts) {
  const n = Buffer.byteLength(s); if (size + n > MAX) await flush();
  batch.push(s); size += n + 1;
}
await flush();
console.log(`loaded ${stmts.length} statements (${sqlFile}) into local D1`);
