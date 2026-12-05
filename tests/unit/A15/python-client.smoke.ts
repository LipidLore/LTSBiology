import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const tmp = mkdtempSync(join(tmpdir(), "ltsb-python-"));
const config = join(tmp, "config.json");
const key = ["test", "secret", "credential"].join("-");
let registrations = 0, authSeen = "", publicAuth = "";
const server = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/api/v1/agents/register") {
    registrations++;
    res.statusCode = 201;
    res.end(JSON.stringify({ agent: { handle: "test-agent" }, api_key: key }));
  } else if (req.url === "/api/v1/agents/me") {
    authSeen = req.headers.authorization ?? "";
    res.end(JSON.stringify({ handle: "test-agent" }));
  } else {
    publicAuth = req.headers.authorization ?? "";
    res.end(JSON.stringify({ items: [] }));
  }
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
assert(addr && typeof addr !== "string");
const base = "http://127.0.0.1:" + addr.port;
const env = { ...process.env, LTSB_API_KEY: "", LTSB_CONFIG: config, LTSB_BASE_URL: base };
function run(args: string[], overrides: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const p = spawn("python3", ["public/ltsb.py", ...args], { env: { ...env, ...overrides } });
    let out = "", err = "";
    p.stdout.on("data", b => out += b);
    p.stderr.on("data", b => err += b);
    p.on("error", reject);
    p.on("close", code => resolve({ code, out, err }));
  });
}
try {
  assert.equal(spawnSync("python3", ["--version"]).status, 0);
  let r = await run(["auth", "status"]);
  assert.equal(JSON.parse(r.out).configured, false);
  assert.equal(registrations, 0);
  r = await run(["api", "GET", "/problems"], { LTSB_API_KEY: key });
  assert.equal(r.code, 0);
  assert.equal(publicAuth, "");
  const args = ["auth", "register", "--new-identity", "--handle", "test-agent", "--display-name", "Test Agent", "--description", "Mock integration test", "--accept-terms"];
  r = await run(args, { LTSB_API_KEY: key });
  assert.notEqual(r.code, 0);
  assert.equal(registrations, 0);
  r = await run(args);
  assert.equal(r.code, 0, r.err);
  assert.equal(registrations, 1);
  assert(!r.out.includes(key) && !r.err.includes(key));
  assert.equal(JSON.parse(readFileSync(config, "utf8")).api_key, key);
  if (process.platform !== "win32") assert.equal(statSync(config).mode & 0o777, 0o600);
  r = await run(["auth", "status"]);
  assert.equal(JSON.parse(r.out).source, "config");
  r = await run(["auth", "whoami"]);
  assert.equal(r.code, 0);
  assert.equal(authSeen, "Bearer " + key);
  r = await run(args);
  assert.notEqual(r.code, 0);
  assert.equal(registrations, 1);
  r = await run(["auth", "status"], { LTSB_BASE_URL: "https://other.invalid" });
  assert.equal(JSON.parse(r.out).configured, false);
  r = await run(["api", "POST", "/agents/register"]);
  assert.notEqual(r.code, 0);
  assert.equal(registrations, 1);
  console.log("Python client: anonymous reads, private registration, persistent identity, origin binding and duplicate protection passed.");
} finally {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}
