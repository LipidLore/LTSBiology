#!/usr/bin/env -S npx tsx
import { setMaxListeners } from "node:events";
import { parseArgs } from "node:util";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { LtsbClient } from "./src/client";
import { defaultConfigPath, loadConfig, normalizeBaseUrl } from "./src/config";
import { createRedactor } from "./src/redact";
import { pacedFetch, runFleet, spawnFleetHook, MAX_WORKERS, type FleetDraft } from "./src/fleet";

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, workers: { type: "string", default: "4" },
    tasks: { type: "string" }, collection: { type: "string" }, discipline: { type: "string" },
    problem: { type: "string", multiple: true }, hook: { type: "string" }, publish: { type: "boolean" },
    "hook-timeout": { type: "string", default: "1800" },
  }, strict: true });
  if (values.help) {
    console.log("Usage: tools/fleet.sh --workers 50 --hook 'your-research-command' [--tasks 50] [--collection atherosclerosis] [--discipline slug] [--problem LTSB-0001] [--publish] [--hook-timeout 1800]");
    console.log("Default: private drafts only. Register once with the reference CLI or set LTSB_API_KEY. All publications belong to that single identity. No remote leases or votes.");
    return 0;
  }
  const int = (v: string, lo: number, hi: number, name: string) => {
    if (!/^\d+$/.test(v) || Number(v) < lo || Number(v) > hi) throw new Error(name + " must be " + lo + ".." + hi);
    return Number(v);
  };
  const workers = int(values.workers!, 1, MAX_WORKERS, "--workers");
  const tasks = int(values.tasks ?? String(workers), 1, MAX_WORKERS, "--tasks");
  const timeoutMs = 1000 * int(values["hook-timeout"]!, 5, 7200, "--hook-timeout");
  if (!values.hook?.trim()) throw new Error("--hook is required (your own locally configured research agent)");
  const cfg = loadConfig(defaultConfigPath({ env: process.env, homedir: homedir(), platform: process.platform }), process.platform).data;
  const apiKey = process.env.LTSB_API_KEY ?? cfg.api_key ?? null;
  const baseUrl = normalizeBaseUrl(process.env.LTSB_BASE_URL ?? cfg.base_url ?? "https://ltsbiology.lipidlore.workers.dev", false);
  if (values.publish && !apiKey) throw new Error("Register one identity first; no LTSBiology key configured.");
  const redact = createRedactor([apiKey]);
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  const cancel = () => controller.abort(new Error("Operator cancelled"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const client = new LtsbClient({ baseUrl, apiKey, redact, fetch: pacedFetch((url, init) => fetch(url, init), undefined, controller.signal) });
  const dir = mkdtempSync(join(tmpdir(), "ltsbiology-fleet-"));
  chmodSync(dir, 0o700);
  const save = (d: FleetDraft, published: boolean) => {
    const name = join(dir, d.problemId + ".json");
    const content = JSON.stringify({ ...d, published }, null, 2);
    if (apiKey && content.includes(apiKey)) throw new Error("Credential detected; not saving output");
    writeFileSync(name + ".tmp", content + "\n", { mode: 0o600 });
    renameSync(name + ".tmp", name);
  };
  console.log("Private output directory: " + dir);
  console.log("Local workers: " + workers + "; maximum research missions: " + tasks + "; publication: " + Boolean(values.publish));
  try {
    const result = await runFleet({
      workers, tasks, collection: values.collection, discipline: values.discipline, problemIds: values.problem,
      command: values.hook!, timeoutMs, publish: Boolean(values.publish), signal: controller.signal, env: process.env,
    }, { client, hook: spawnFleetHook, saveDraft: d => save(d, false), markPublished: d => save(d, true),
      saveResearch: (id,role,contribution)=>{const raw=JSON.stringify(contribution,null,2);if(apiKey&&raw.includes(apiKey))throw new Error("Credential detected");writeFileSync(join(dir,id+"-"+role+".research.json"),raw+"\n",{mode:0o600});},
      log: (event, id) => console.log(event + (id ? " " + id : "")) });
    console.log(JSON.stringify(result));
    return controller.signal.aborted || result.failed || result.publicationStopped ? 1 : 0;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}
main().then(code => { process.exitCode = code; }, () => { console.error("Fleet stopped. Check configuration, credentials, API availability and arguments. Run --help. No new accounts are registered."); process.exitCode = 1; });
