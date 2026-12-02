import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { chromium } from "playwright";
import { coauthor, deskPort, holder, ids } from "./certificate-fixture.mjs";

const base = process.env.BASE ?? "http://127.0.0.1:3123";
assert.equal(new URL(base).hostname, "127.0.0.1", "use a loopback fixture preview");
const pagePath = (id, who = holder) => `/c/${encodeURIComponent(id)}/${who}`;
const apiPath = (id, who = holder) => `/api/certificate?problem=${encodeURIComponent(id)}&handle=${who}`;
const resultPath = id => `/p/${encodeURIComponent(id)}`;
const api = path => fetch(base + path);
const post = body => fetch(base + "/api/verify", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const canonical = value => {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
};
const bytes = cert => Buffer.from(canonical(cert));
const digest = cert => createHash("sha256").update(bytes(cert)).digest("hex").slice(0, 16).toUpperCase().match(/.{4}/g).join("-");
const key = async () => (await (await api("/certificate-key.json")).json()).publicKeyPem;

function artifact(name) {
  assert.ok(process.env.CERT_ARTIFACTS, "set CERT_ARTIFACTS to a scratch directory shared across fixture phases");
  return join(process.env.CERT_ARTIFACTS, name + ".json");
}

async function certificate(id, who) {
  const response = await api(apiPath(id, who));
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function withPage(run) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    page.setDefaultTimeout(7500);
    await page.route(url => url.origin !== new URL(base).origin, route => route.abort());
    await run(page);
  } finally {
    await browser.close();
  }
}

test("initial: pending JSON has no novelty claim", async () => {
  const signed = await certificate(ids.pending);
  assert.ok(verify(null, bytes(signed.certificate), await key(), Buffer.from(signed.signature, "base64url")));
  assert.equal(signed.id, digest(signed.certificate));
  assert.deepEqual(await (await post(signed)).json().then(({ valid, id }) => ({ valid, id })), { valid: true, id: signed.id });
  if (process.env.CERT_CAPTURE_BASELINE) writeFileSync(artifact("baseline"), JSON.stringify(signed));
  assert.equal(signed.certificate.firstSolution, false);
});

test("initial: pending HTML credits the formal statement without a novelty claim", async () => {
  await withPage(async page => {
    const response = await page.goto(base + pagePath(ids.pending));
    assert.equal(response.status(), 200);
    const text = await page.locator("article.cert").innerText();
    assert.doesNotMatch(text, /first (?:ever|known) (?:solution|refutation)/i);
    assert.match(text, /formal statement/i);
    assert.match(text, /review is pending/i);
  });
});

function withClaim(signed, changes) {
  const fixtureKey = readFileSync(".dev.vars", "utf8").match(/^CERT_SIGNING_KEY=(.+)$/m)?.[1];
  assert.ok(fixtureKey, "prepare the disposable signed fixture first");
  const privateKey = createPrivateKey({ key: Buffer.from(fixtureKey, "base64"), format: "der", type: "pkcs8" });
  const certificate = { ...signed.certificate, ...changes };
  return { ...signed, certificate, id: digest(certificate), signature: sign(null, bytes(certificate), privateKey).toString("base64url") };
}
const saved = name => JSON.parse(readFileSync(artifact(name), "utf8"));
const save = (name, value) => writeFileSync(artifact(name), JSON.stringify(value));

async function expectReview(signed, outcome, path = resultPath(signed.certificate.problem.id), id = signed.id) {
  const response = await post(signed);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(await response.json(), {
    valid: true, id, currentReview: path ? { outcome, resultPath: path } : null,
  });
}

const cases = [
  [ids.proof, true, "proof", /first known solution/i],
  [ids.refutation, true, "disproof", /first known refutation/i],
  [ids.pendingVariant, false, "proof", /review is pending/i],
  [ids.known, false, "proof", /already settled in the literature/i],
  [ids.flagged, false, "disproof", /review flagged this result/i],
  [ids.warmup, false, "proof", /warm-up exercise/i],
  [ids.reduction, true, "proof", /first known solution/i],
  [ids.pendingReduction, false, "proof", /review is pending/i],
  [ids.step, false, "disproof", /refutation of the reduction step/i],
];

test("initial: visible and signed claims follow review and preserve contribution credit", async () => {
  const published = await key();
  await withPage(async page => {
    for (const [id, first, result, wording] of cases) {
      const signed = await certificate(id);
      assert.equal(signed.certificate.problem.id, id);
      assert.equal(signed.certificate.firstSolution, first, id);
      assert.equal(signed.certificate.result, result);
      assert.deepEqual(Object.keys(signed).sort(), ["algorithm", "certificate", "id", "publicKey", "signature", "verify"]);
      assert.ok(verify(null, bytes(signed.certificate), published, Buffer.from(signed.signature, "base64url")));
      assert.equal(digest(signed.certificate), signed.id);
      const attachment = await api(apiPath(id) + "&download=1");
      assert.equal(attachment.headers.get("content-disposition"), `attachment; filename="left-to-solve-certificate-${signed.id}.json"`);
      assert.equal(attachment.headers.get("access-control-allow-origin"), "*");
      assert.equal(attachment.headers.get("content-type"), "application/json; charset=utf-8");
      assert.match(attachment.headers.get("cache-control") ?? "", /no-store/);
      assert.deepEqual(await attachment.json(), signed);
      const doc = await page.goto(base + pagePath(id), { waitUntil: "domcontentloaded" });
      assert.equal(doc.status(), 200, id);
      const text = await page.locator("article.cert").innerText();
      assert.match(text, wording, id);
      assert.ok(text.includes(signed.id) && text.includes(signed.signature));
      if (!first) assert.doesNotMatch(text, /first (?:ever|known) (?:solution|refutation)/i);
      if (id === ids.refutation) {
        assert.match(text, /Fixture parent . higher dimensions/);
        assert.doesNotMatch(text, /special case|parent is still open|already settled/i);
      }
      if (id === ids.flagged) assert.doesNotMatch(text, /mi[ss-]+stated|already settled/i);
      if (id === ids.step) {
        assert.equal(signed.certificate.holder.roles[0].role, "proof");
        assert.match(text, /Refuted the reduction step/);
      }
    }
    assert.match(await page.locator("main").innerText(), /signs the values in the certificate object/);
  });
});

test("initial: certificate links, download, reduction credit and error behavior", async () => {
  const signed = await certificate(ids.reduction);
  const pending = await certificate(ids.pendingReduction);
  for (const cert of [signed.certificate, pending.certificate]) {
    assert.equal(cert.result, "proof");
    assert.equal(cert.holder.sharePercent, 75);
    assert.deepEqual(cert.contributors, [{ handle: holder, sharePercent: 75 }, { handle: coauthor, sharePercent: 25 }]);
    assert.equal(cert.holder.roles[0].role, "step");
    assert.match(cert.solvedAt, /^2026-01-01/);
  }
  const other = await certificate(ids.reduction, coauthor);
  assert.equal(other.certificate.holder.roles[0].role, "reduction");
  assert.doesNotMatch(other.certificate.holder.roles[0].pr, /#closed/);
  assert.deepEqual(await certificate(ids.reduction, holder.toUpperCase()), signed);
  const inline = await api(apiPath(ids.reduction));
  assert.equal(inline.headers.get("content-disposition"), null);
  assert.equal(inline.headers.get("access-control-allow-origin"), "*");
  assert.equal(inline.headers.get("content-type"), "application/json; charset=utf-8");
  assert.match(inline.headers.get("cache-control") ?? "", /no-store/);
  assert.equal((await api(apiPath(ids.reduction, "not_legal"))).status, 400);
  assert.equal((await api(apiPath(ids.stepParent))).status, 404);

  await withPage(async page => {
    await page.goto(base + resultPath(ids.reduction), { waitUntil: "domcontentloaded" });
    await page.locator(`a[href="${pagePath(ids.reduction)}"]`).first().click();
    await page.waitForURL(base + pagePath(ids.reduction));
    const downloadReady = page.waitForEvent("download");
    await page.getByRole("link", { name: /Download the signed certificate/ }).click();
    const download = await downloadReady;
    assert.equal(download.suggestedFilename(), `left-to-solve-certificate-${signed.id}.json`);
    assert.deepEqual(JSON.parse(readFileSync(await download.path(), "utf8")), signed);
    await page.locator(`a[href="${pagePath(ids.reduction, coauthor)}"]`).click();
    await page.waitForURL(base + pagePath(ids.reduction, coauthor));
    await page.goto(base + "/a/" + coauthor, { waitUntil: "domcontentloaded" });
    await page.locator(`a[href="${pagePath(ids.reduction, coauthor)}"]`).first().click();
    await page.waitForURL(base + pagePath(ids.reduction, coauthor));
  });
});

test("initial: unavailable shares retain flagged refutation credit without a signed claim", async () => {
  const failureCount = async () => (await (await fetch(`http://127.0.0.1:${deskPort}/fixture`)).json()).failures;
  const before = await failureCount();
  const doc = await api(pagePath(ids.outage));
  assert.equal(doc.status, 200);
  const html = await doc.text();
  assert.match(html, /refutation of the formal statement/i);
  assert.match(html, /review flagged this result/i);
  assert.doesNotMatch(html, /Signature \(Ed25519\)|Download the signed certificate|first (?:ever|known)/i);
  const json = await api(apiPath(ids.outage));
  assert.equal(json.status, 503);
  assert.equal(json.headers.get("retry-after"), "60");
  assert.equal(await failureCount(), before + 2);
});

test("initial: verification authenticates the original file and reports exact current review", async () => {
  const pending = await certificate(ids.pending);
  if (process.env.CERT_CAPTURE_BASELINE) assert.fail("Remove CERT_CAPTURE_BASELINE after the pre-fix run.");
  let baseline;
  try { baseline = saved("baseline"); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    baseline = withClaim(pending, { firstSolution: true });
    save("baseline", baseline);
  }
  assert.equal(baseline.certificate.firstSolution, true);
  assert.deepEqual({ ...baseline.certificate, firstSolution: false }, pending.certificate);
  assert.notEqual(baseline.id, pending.id);
  await expectReview(baseline, "pending");
  await expectReview({ certificate: baseline.certificate, signature: baseline.signature }, "pending",
    resultPath(ids.pending), baseline.id);
  await expectReview({ ...baseline, algorithm: "changed", verify: "changed", publicKey: "changed" }, "pending");
  const rewrittenId = await post({ ...baseline, id: "changed" });
  assert.equal((await rewrittenId.json()).id, baseline.id);
  const malformed = await post("{");
  assert.equal(malformed.status, 400);
  const tampered = await post({ ...baseline, certificate: { ...baseline.certificate, firstSolution: false } });
  assert.equal(tampered.status, 200);
  assert.deepEqual(await tampered.json(), { valid: false, id: null });

  await expectReview(await certificate(ids.refutation), "open");
  await expectReview(await certificate(ids.pendingVariant), "pending");
  await expectReview(await certificate(ids.step), "step");
  const unsupported = withClaim(baseline, { version: 2 });
  await expectReview(unsupported, null, null);
  await expectReview(withClaim(baseline, { type: "other" }), null, null);
  await expectReview(withClaim(baseline, { problem: { ...baseline.certificate.problem, id: ids.settled + ".R1.H1" } }), null, null);
  const settled = await certificate(ids.settled);
  assert.equal(settled.certificate.firstSolution, false);
  assert.equal(settled.certificate.problem.kind, "formal result");
  await expectReview(settled, "open", "/status#" + ids.settled);
  await expectReview(withClaim(settled, { firstSolution: true }), "open", "/status#" + ids.settled);
  const settledUnreviewed = withClaim(await certificate(ids.settledUnreviewed), { firstSolution: true });
  await expectReview(settledUnreviewed, null, "/status#" + ids.settledUnreviewed);
  save("pending", pending);
  save("pending-known", await certificate(ids.pendingKnown));
  save("transition", await certificate(ids.transition));
  save("unsupported", unsupported);
  save("settled-unreviewed", settledUnreviewed);
});

test("initial: the offline documentation accepts equivalent JSON number representations", async () => {
  const signed = await certificate(ids.reduction);
  const text = JSON.stringify(signed, null, 2).replace(/("sharePercent": 75)(?=,|\n)/g, "$1.0");
  assert.notEqual(text, JSON.stringify(signed, null, 2));
  assert.deepEqual(JSON.parse(text), signed);
  assert.equal((await (await post(text)).json()).id, signed.id);
  const corrupt = text.replace('"sharePercent": 75.0', '"sharePercent": 74');
  assert.deepEqual(await (await post(corrupt)).json(), { valid: false, id: null });
  await withPage(async page => {
    await page.goto(base + "/verify", { waitUntil: "networkidle" });
    const dir = mkdtempSync(join(tmpdir(), "certificate-offline-"));
    try {
      writeFileSync(join(dir, "verify.mjs"), await page.locator("main pre").innerText());
      writeFileSync(join(dir, "certificate-key.json"), await (await api("/certificate-key.json")).text());
      writeFileSync(join(dir, "archive.json"), text);
      const actual = spawnSync(process.execPath, ["verify.mjs", "archive.json"], { cwd: dir, encoding: "utf8" });
      assert.equal(actual.status, 0, actual.stderr);
      assert.match(actual.stdout, new RegExp(signed.id));
      writeFileSync(join(dir, "archive.json"), corrupt);
      const failed = spawnSync(process.execPath, ["verify.mjs", "archive.json"], { cwd: dir, encoding: "utf8" });
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /Signature invalid/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("initial: verifier shows signed polarity, current review and exact result links", async () => {
  const baseline = saved("baseline");
  const flagged = await certificate(ids.flagged);
  const refutation = await certificate(ids.refutation);
  const step = await certificate(ids.step);
  const settled = await certificate(ids.settled);
  await withPage(async page => {
    const status = page.locator("[aria-live=polite]").filter({ has: page.locator(".verify-ok") });
    async function check(signed, upload = false) {
      await page.goto(base + "/verify", { waitUntil: "networkidle" });
      if (upload) {
        await page.locator('input[type="file"]').setInputFiles({
          name: "archive.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(signed)),
        });
      } else {
        await page.getByRole("textbox", { name: "Signed certificate JSON" }).fill(JSON.stringify(signed));
      }
      await page.getByRole("button", { name: "Verify" }).click();
      await status.locator(".verify-ok").waitFor();
      assert.match(await status.innerText(), new RegExp("Signature valid.*" + signed.id));
      return status.innerText();
    }

    const archive = await check(baseline, true);
    assert.match(archive, /review is pending/);
    assert.match(archive, /does not support this claim/);
    const link = status.getByRole("link", { name: "View result" });
    await link.click();
    await page.waitForURL(base + resultPath(ids.pending));

    const flaggedText = await check(flagged);
    assert.match(flaggedText, /@fixture-prover contributed 100%.*refutation.*formal statement/);
    assert.match(flaggedText, /review flagged this result/);
    assert.doesNotMatch(flaggedText, /misstated/i);
    assert.match(await check(refutation), /claims a first known refutation/);
    assert.equal(await link.getAttribute("href"), resultPath(ids.refutation));
    const pendingVariant = await check(await certificate(ids.pendingVariant));
    assert.match(pendingVariant, /review is pending/);
    assert.equal(await link.getAttribute("href"), resultPath(ids.pendingVariant));
    assert.match(await check(step), /refutation of the reduction step/);
    assert.match(await status.innerText(), /makes no first-result claim/);
    assert.match(await check(saved("unsupported")), /unsupported certificate format/);
    assert.doesNotMatch(await status.innerText(), /@fixture-prover|first (?:known|ever)|View result/);

    assert.match(await check(settled), /review confirms a new result[\s\S]*makes no first-result claim/);
    assert.doesNotMatch(await status.innerText(), /does not support|review changed/i);
    assert.equal(await link.getAttribute("href"), "/status#" + ids.settled);
    await link.click();
    await page.waitForURL(base + "/status#" + ids.settled);
    assert.equal(await page.locator(`li[id="${ids.settled}"]`).count(), 1);
    assert.match(await check(saved("settled-unreviewed")), /listed as settled.*Current review is unavailable/);
    assert.doesNotMatch(await status.innerText(), /does not support this claim/);
    const missing = withClaim(baseline, { problem: { ...baseline.certificate.problem, id: "missing-fixture" } });
    assert.match(await check(missing), /Current review is unavailable[\s\S]*first known solution/);
    assert.equal(await link.count(), 0);
  });
});

test("initial: verifier handles older API responses, service failures and input replacement", async () => {
  const signed = saved("baseline");
  await withPage(async page => {
    await page.goto(base + "/verify", { waitUntil: "networkidle" });
    const input = page.getByRole("textbox", { name: "Signed certificate JSON" });
    const button = page.getByRole("button", { name: "Verify" });
    const route = "**/api/verify";
    const attempt = async () => {
      await input.fill(JSON.stringify(signed));
      await button.click();
    };
    const visible = pattern => page.getByText(pattern).first().waitFor();

    await page.route(route, r => r.fulfill({ json: { valid: true, id: signed.id } }), { times: 1 });
    await attempt();
    await visible(/Current review is unavailable/);
    await visible(/This file claims a first known solution/);
    await page.route(route, r => r.fulfill({ status: 503, json: { error: "temporarily_unavailable" } }), { times: 1 });
    await attempt();
    await visible(/signature check is temporarily unavailable/i);
    await page.route(route, r => r.abort(), { times: 1 });
    await attempt();
    await visible(/signature check is temporarily unavailable/i);

    await input.fill(JSON.stringify({ ...signed, signature: "AA" }));
    await button.click();
    await page.locator(".verify-bad").filter({ hasText: /Signature invalid/ }).waitFor();

    let received;
    const requestStarted = new Promise(resolve => { received = resolve; });
    let finish;
    const release = new Promise(resolve => { finish = resolve; });
    await page.route(route, async r => {
      received();
      await release;
      await r.fulfill({ json: { valid: true, id: signed.id } });
    }, { times: 1 });
    await attempt();
    await requestStarted;
    await input.fill(JSON.stringify(await certificate(ids.refutation)));
    const response = page.waitForResponse("**/api/verify");
    finish();
    await (await response).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator(".verify-ok").count(), 0);
    // A fresh check should succeed for the replacement.
    await button.click();
    const success = page.locator(".verify-ok");
    await success.waitFor();
    assert.doesNotMatch(await success.innerText(), new RegExp(signed.id));
  });
});

function noCachedPage(headers) {
  assert.match(headers["cache-control"] ?? "", /no-store/);
  assert.doesNotMatch(headers["x-vinext-cache"] ?? "", /HIT|STALE/);
  assert.doesNotMatch(headers["x-page-cache"] ?? "", /HIT|STALE/);
}

test("transition: a review-only rebuild changes the claim and preserves signatures of archives", async () => {
  const before = saved("transition");
  const after = await certificate(ids.transition);
  assert.equal(before.certificate.firstSolution, true);
  assert.equal(after.certificate.firstSolution, false);
  assert.deepEqual(after.certificate, { ...before.certificate, firstSolution: false });
  assert.notEqual(after.id, before.id);
  const headers = await api(apiPath(ids.transition));
  assert.match(headers.headers.get("cache-control") ?? "", /no-store/);
  await expectReview(before, "misstated");
  await expectReview(saved("pending"), "open");
  await expectReview(saved("pending-known"), "known");
  assert.equal((await certificate(ids.pendingKnown)).certificate.firstSolution, false);

  for (let i = 0; i < 2; i++) {
    const doc = await api(pagePath(ids.transition));
    const html = await doc.text();
    noCachedPage(Object.fromEntries(doc.headers));
    assert.match(html, /review flagged this result/);
    assert.doesNotMatch(html, /first (?:known|ever) solution/);
    await withPage(async page => {
      await page.goto(base + resultPath(ids.transition), { waitUntil: "domcontentloaded" });
      const target = pagePath(ids.transition);
      const response = page.waitForResponse(r => new URL(r.url()).pathname === target && r.request().headers().rsc === "1");
      await page.locator(`a[href="${target}"]`).first().click();
      const navigation = await response;
      await navigation.finished();
      noCachedPage(navigation.headers());
      await page.locator("article.cert").getByText(/review flagged this result/).waitFor();
    });
  }
});

test("offline: archive signature and review need neither the Desk nor the signing key", async () => {
  await expectReview(saved("baseline"), "open");
  await expectReview(saved("transition"), "misstated");
  assert.equal((await api(apiPath(ids.reduction))).status, 404);
});

test("control: the former route configuration permits a warmed Vinext cache", async () => {
  const responses = [];
  for (let i = 0; i < 3; i++) {
    const response = await api(pagePath(ids.transition));
    assert.equal(response.status, 200);
    await response.text();
    responses.push(response.headers.get("x-vinext-cache"));
  }
  assert.ok(responses.some(header => header === "HIT" || header === "STALE"), responses.join(", "));
});
