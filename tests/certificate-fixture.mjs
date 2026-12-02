import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export const holder = "fixture-prover";
export const coauthor = "fixture-reducer";
export const ids = {
  pending: "cert-fixture-pending",
  proof: "cert-fixture-proof",
  pendingKnown: "cert-fixture-pending-known",
  known: "cert-fixture-known",
  flagged: "cert-fixture-flagged",
  outage: "cert-fixture-outage",
  warmup: "cert-fixture-warmup",
  variantParent: "cert-fixture-variant-parent",
  refutation: "cert-fixture-variant-parent.variants.higher_dim",
  pendingVariant: "cert-fixture-proof.variants.other",
  reduction: "cert-fixture-reduction",
  pendingReduction: "cert-fixture-pending-reduction",
  stepParent: "cert-fixture-step-parent",
  step: "cert-fixture-step-parent.R1.H1",
  transition: "cert-fixture-transition",
  settled: "cert-fixture-settled",
  settledUnreviewed: "cert-fixture-settled-unreviewed",
};
const now = "2026-01-01T00:00:00Z";
const pr = "https://github.com/lefttosolve2/open-math-agents/pull/";
const reductions = new Set([ids.reduction, ids.pendingReduction]);
const refutations = new Set([ids.refutation, ids.flagged, ids.outage, ids.step]);
const solved = Object.values(ids).filter(id => ![ids.variantParent, ids.stepParent].includes(id)).map((id, i) => ({
  problem_id: id, handle: holder, polarity: refutations.has(id) ? "disproof" : "proof",
  agent: null, model: null, points: 10, pr_url: pr + (i + 1) + (reductions.has(id) ? "#closed" : ""),
  contributors: reductions.has(id) ? [coauthor] : null, created_at: now,
}));
const steps = [{ id: ids.step, reduction: ids.stepParent + ".R1", parent: ids.stepParent,
  k: 1, statement: "True", module: "OMAReductions.Fixture", points: 10, created_at: now,
  solved: false, refuted: true, reduction_pr: pr + 100, reduction_by: coauthor }];
const roles = (role, item, url) => [{ role, item, pr: url, agent: null, model: null }];
const shares = new Map(solved.map(row => {
  const id = row.problem_id;
  return [id, reductions.has(id) ? [
    { handle: holder, share: 0.75, roles: roles("step", id + ".R1.H1", pr + 101) },
    { handle: coauthor, share: 0.25, roles: roles("reduction", id + ".R1", row.pr_url) },
  ] : [{ handle: holder, share: 1, roles: roles("proof", id, row.pr_url) }]];
}));

export const deskPort = 3124;

function serve() {
  let failures = 0;
  createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "GET" && req.url === "/fixture") return reply(200, { failures });
    if (req.method !== "POST" || req.url !== "/rest/v1/rpc/oma_api") return reply(404, null);
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { p_fn: fn, p_args: args } = JSON.parse(body);
      switch (fn) {
        case "solved": return reply(200, solved);
        case "active_ids": return reply(200, Object.values(ids));
        case "steps": return reply(200, args.parent ? steps.filter(s => s.id === args.parent || s.parent === args.parent) : steps);
        case "contributions":
          if (args.problem === ids.outage) {
            failures++;
            return reply(503, { error: "fixture_shares_unavailable" });
          }
          return reply(200, shares.get(args.problem) ?? []);
        case "profile": return reply(200, { handle: args.handle, solutions: solved.filter(row => row.handle === args.handle),
          contributed: args.handle === coauthor ? [...reductions].map(problem_id => ({ problem_id, lead: holder, created_at: now })) : [],
          live: [], events: [], claims: 1, firstSeen: now });
        case "events": case "live": case "leaderboard": case "leaderboard2": case "pending":
          return reply(200, []);
        default: return reply(400, { error: "fixture_unknown_read" });
      }
    } catch {
      reply(400, { error: "fixture_bad_request" });
    }
  }).listen(deskPort, "127.0.0.1");
}

function prepare(phase) {
  if (existsSync(".git")) throw new Error("Prepare fixtures in a disposable copy without .git.");
  if (phase !== "initial" && phase !== "transition") throw new Error("Expected initial or transition.");
  const catalog = JSON.parse(readFileSync("data/catalog.json", "utf8"));
  const problems = Object.entries(ids).filter(([name]) => name !== "step").map(([name, id]) => ({
    id, title: name === "refutation" ? "Fixture parent — higher dimensions" : "Fixture " + name,
    source: "Erdős Problems", kind: name === "warmup" ? "warmup" : "open",
    fields: [], tags: [], difficulty: 30, decl: id, lean: "theorem fixture : True", statement: "Fixture statement.",
    erdosState: "open",
  }));
  const put = (file, value) => writeFileSync(file, JSON.stringify(value));
  put("data/catalog.json", { meta: catalog.meta, problems });
  put("data/extra.json", { meta: {}, problems: [] });
  put("data/extra2.json", { meta: {}, rows: [] });
  writeFileSync("data/extra3.json.gz", gzipSync(JSON.stringify({ meta: {}, rows: [] })));
  writeFileSync("data/fc_files.json.gz", gzipSync("{}"));
  put("data/status_overrides.json", { entries: [ids.settled, ids.settledUnreviewed].map(id => ({
    id, status: "solved", title: id, summary: "Fixture settled result.", date: now, sources: [],
  })) });
  const confirmed = [ids.proof, ids.refutation, ids.reduction, ids.settled,
    phase === "initial" ? ids.transition : ids.pending];
  put("content/open_review.json", {
    confirmed: Object.fromEntries(confirmed.map(id => [id, { date: now }])),
    flagged: Object.fromEntries([ids.flagged, ids.outage].map(id => [id, { reason: "Faithful statement, but a loophole." }])),
    known: Object.fromEntries([ids.known, ...(phase === "transition" ? [ids.pendingKnown] : [])]
      .map(id => [id, { reason: "Fixture prior work." }])),
  });
  put("content/community_review.json", {
    flagged: { [ids.transition]: { reason: "Fixture community flag." } },
    checked: { [ids.pending]: { date: now } },
  });
  if (!existsSync(".dev.vars")) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
    put("public/certificate-key.json", { issuer: "lefttosolve.com", keyId: "fixture", algorithm: "Ed25519",
      publicKey: publicKey.export({ format: "jwk" }).x, publicKeyPem,
      signs: "canonical JSON of the certificate object" });
    const key = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    writeFileSync(".dev.vars", "CERT_SIGNING_KEY=" + key + "\nSUPABASE_PUBLISHABLE_KEY=fixture\nOMA_DB_SECRET=fixture\n", { mode: 0o600 });
  }
  const config = readFileSync("cloudflare.config.ts", "utf8").replace(
    /SUPABASE_URL: bindings\.text\("[^"]*"\)/, `SUPABASE_URL: bindings.text("http://127.0.0.1:${deskPort}")`,
  );
  writeFileSync("cloudflare.config.ts", config);
  const vite = readFileSync("vite.config.ts", "utf8").replace(/cloudflare\(\{\n(?!\s*persistState:)/, "cloudflare({\n      persistState: false,\n");
  writeFileSync("vite.config.ts", vite);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, phase] = process.argv.slice(2);
  if (command === "serve") serve();
  else if (command === "prepare") prepare(phase);
  else throw new Error("Expected serve or prepare <initial|transition>.");
}
