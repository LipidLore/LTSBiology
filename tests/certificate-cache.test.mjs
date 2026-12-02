import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../worker/entry.ts", import.meta.url), "utf8");
const path = "/c/cert-fixture-proof/fixture-prover";

function worker(sourceText, { cached }) {
  const reads = [];
  const writes = [];
  const renders = [];
  const queued = [];
  const module = { exports: {} };
  const handler = { fetch: req => {
    renders.push(req.url);
    return new Response("fresh certificate", { headers: { "Content-Type": "text/html", "Cache-Control": "s-maxage=60" } });
  }};
  const cache = {
    async match(req) {
      reads.push(new URL(req.url).pathname);
      return cached ? new Response("previous certificate", {
        headers: { "Content-Type": "text/html", "x-page-cache-fresh-until": "1" },
      }) : undefined;
    },
    async put(req, res) {
      writes.push(new URL(req.url).pathname);
      await res.text();
    },
  };
  const code = ts.transpile(sourceText, { module: ts.ModuleKind.CommonJS, esModuleInterop: true });
  runInNewContext(code, {
    exports: module.exports, module, Headers, Request, Response, URL, setTimeout, console, caches: { default: cache },
    require(specifier) {
      if (specifier === "vinext/server/fetch-handler") return handler;
      if (specifier === "virtual:vite-rsc/assets-manifest") return {};
      throw new Error("Unexpected worker dependency: " + specifier);
    },
  });
  return { fetch: req => module.exports.default.fetch(req, {}, { waitUntil: p => queued.push(p) }), reads, writes, renders, queued };
}

test("certificate documents skip stale human and crawler cache entries before any lookup or write", async () => {
  const previous = source.replace("api|c|_next", "api|_next");
  assert.notEqual(previous, source, "control must restore the pre-fix certificate eligibility");
  for (const userAgent of ["Mozilla/5.0", "Googlebot/2.1"]) {
    const request = new Request("https://lefttosolve.com" + path, { headers: { "User-Agent": userAgent } });
    const slot = userAgent.includes("bot") ? "__html_bot" : "__html";
    const control = worker(previous, { cached: true });
    assert.equal(await (await control.fetch(request)).text(), "previous certificate");
    await Promise.all(control.queued);
    assert.match(control.reads[0], new RegExp("^/" + slot + "/"));
    assert.equal(control.writes.length, 1);

    const fixed = worker(source, { cached: true });
    assert.equal(await (await fixed.fetch(request)).text(), "fresh certificate");
    await Promise.all(fixed.queued);
    assert.deepEqual(fixed.reads, []);
    assert.deepEqual(fixed.writes, []);
    assert.deepEqual(fixed.renders, [request.url]);
  }
});
