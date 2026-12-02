// Browser tests of the physics section. Run against a server built or started with or without the flag:
//   BASE=http://localhost:3001 PHYSICS=1 node tests/physics.e2e.mjs   (section on: pages, filters, proposal form)
//   BASE=http://localhost:3123 node tests/physics.e2e.mjs             (section off: every /physics page is a 404, no nav link)
import { createRequire } from "node:module";
import fs from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3123";
const ON = process.env.PHYSICS === "1";
let failures = 0;
const ok = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + extra}`); failures += !cond; };
const status = async (p) => (await fetch(BASE + p, { redirect: "manual" })).status;

const home = await (await fetch(BASE + "/physics-nav-probe-does-not-exist")).text();
ok(`nav link ${ON ? "present" : "absent"}`, home.includes('href="/physics"') === ON);
for (const p of ["/physics", "/physics/propose", "/physics/verify"]) ok(`${p} is ${ON ? "200" : "404"}`, (await status(p)) === (ON ? 200 : 404));
ok("unknown physics problem is a 404", (await status("/physics/p/no-such-problem-here")) === 404);
ok("unknown physics brief is a 404", (await status("/physics/p/no-such-problem-here/agent.txt")) === 404);
const apiRes = await fetch(BASE + "/api/physics");
ok(`/api/physics is ${ON ? "200" : "404"}`, apiRes.status === (ON ? 200 : 404));
if (ON) {
  const j = await apiRes.json();
  ok("/api/physics lists the catalogue", Array.isArray(j.problems) && j.count === j.problems.length);
  if (j.problems.length) ok("a listed problem has its brief", (await status(new URL(j.problems[0].brief).pathname)) === 200);
}
const sitemap = await (await fetch(BASE + "/sitemap.xml")).text();
ok(`sitemap ${ON ? "lists" : "omits"} the physics pages`, sitemap.includes("/physics/propose") === ON);

if (ON) {
  const pre = process.env.PW_CHROMIUM ?? "/opt/pw-browsers/chromium";
  const browser = await chromium.launch(fs.existsSync(pre) && fs.statSync(pre).isFile() ? { executablePath: pre } : {});
  for (const [label, viewport] of [["desktop", { width: 1000, height: 900 }], ["phone", { width: 390, height: 800 }]]) {
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (const p of ["/physics", "/physics/propose", "/physics/verify"]) {
      await page.goto(BASE + p, { waitUntil: "networkidle" });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      ok(`${label} ${p}: no horizontal scroll`, overflow <= 0, `${overflow}px`);
    }

    // listing: empty state, or the search and filters narrow the rows
    await page.goto(BASE + "/physics", { waitUntil: "networkidle" });
    const rows = await page.locator("a.phys-row").count();
    if (rows === 0) ok(`${label} listing: empty catalogue says so and links to the form`, await page.getByText("No physics problem yet.").isVisible());
    else {
      await page.fill('input[aria-label="Search physics problems"]', "zzzz-no-match-zzzz");
      ok(`${label} listing: a search with no match shows the empty result`, (await page.locator("a.phys-row").count()) === 0 && await page.getByText("Nothing matches.").isVisible());
      await page.getByRole("button", { name: "Clear the filters" }).click();
      ok(`${label} listing: clearing restores every row`, (await page.locator("a.phys-row").count()) === rows);
    }

    // proposal form: fill it with a clearly marked example and get a valid file and a GitHub link
    await page.goto(BASE + "/physics/propose", { waitUntil: "networkidle" });
    await page.evaluate(() => { try { localStorage.clear(); } catch {} });
    await page.reload({ waitUntil: "networkidle" });
    ok(`${label} form: starts invalid, GitHub button disabled`, await page.getByRole("button", { name: "Open on GitHub" }).isDisabled());
    const form = page.locator("form.pb");
    await form.getByRole("textbox", { name: /^Title/ }).fill("EXAMPLE ONLY: browser test proposal");
    ok(`${label} form: the id follows the title`, (await form.getByRole("textbox", { name: /^File\ name\ \(id\)/ }).inputValue()) === "example-only-browser-test-proposal");
    await form.getByRole("textbox", { name: /^The\ problem/ }).fill("EXAMPLE ONLY (browser test, not a real problem). Placeholder text with $x$ math, long enough for the eighty character rule.");
    await form.getByRole("button", { name: "Preview the math" }).click();
    await page.locator(".pb-preview .katex").first().waitFor({ timeout: 10000 });
    ok(`${label} form: the math preview typesets the statement`, (await page.locator(".pb-preview .katex").count()) >= 1);
    await form.getByRole("textbox", { name: /^Why\ it\ is\ open/ }).fill("EXAMPLE ONLY: placeholder text for the browser test.");
    await form.getByRole("textbox", { name: /^References/ }).fill("https://example.org/test");
    await form.getByRole("button", { name: "Cosmology" }).click();
    await form.getByRole("radio", { name: /^Certified computation/ }).check();
    ok(`${label} form: certified asks for the quantity`, await form.getByRole("textbox", { name: /^Quantity\ to\ compute/ }).isVisible());
    await form.getByRole("textbox", { name: /^Quantity\ to\ compute/ }).fill("EXAMPLE ONLY: placeholder quantity");
    await form.getByRole("textbox", { name: /^Why\ this\ contract\ fits/ }).fill("EXAMPLE ONLY: placeholder verification note for the test.");
    await form.getByRole("textbox", { name: /^Your\ GitHub\ login/ }).fill("example-user");
    ok(`${label} form: passes the format check`, await page.getByText("The file passes the format check.").isVisible());
    const href = await page.getByRole("link", { name: "Open on GitHub" }).getAttribute("href");
    const u = new URL(href);
    ok(`${label} form: GitHub link creates the file with the JSON`, u.pathname.endsWith("/new/main/content/physics/problems") &&
      u.searchParams.get("filename") === "example-only-browser-test-proposal.json" &&
      JSON.parse(u.searchParams.get("value")).verify === "certified");
    // switching to a review contract drops the quantity from the file
    await form.getByRole("radio", { name: /^Reviewed argument/ }).check();
    ok(`${label} form: quantity not in a review proposal`, !("quantity" in JSON.parse(await page.locator("pre.pb-json").innerText())));
    // the vote refuses a file over 20 KB of UTF-8, which 8,000 characters of non-Latin text exceed: so does the form
    const statement = form.getByRole("textbox", { name: /^The\ problem/ });
    const before = await statement.inputValue();
    await statement.fill("EXAMPLE ONLY " + "\u91cf".repeat(7900));
    await form.getByRole("button", { name: "Show" }).click();
    ok(`${label} form: a file over 20 KB is refused like the vote does`, await page.locator(".pb-errs").getByText(/more than 20 KB/).isVisible() &&
      await page.getByRole("button", { name: "Open on GitHub" }).isDisabled());
    await statement.fill(before);
    // the draft survives a reload
    await page.reload({ waitUntil: "networkidle" });
    ok(`${label} form: draft kept in this browser`, (await page.locator("form.pb").getByRole("textbox", { name: /^Title/ }).inputValue()) === "EXAMPLE ONLY: browser test proposal");
    // a broken or outdated draft does not break the form
    await page.evaluate(() => localStorage.setItem("physics-proposal-draft", JSON.stringify({ title: 42, fields: "Cosmology", verify: "none", references: null })));
    await page.reload({ waitUntil: "networkidle" });
    ok(`${label} form: a broken saved draft is ignored`, (await page.locator("form.pb").getByRole("textbox", { name: /^Title/ }).inputValue()) === "" &&
      await page.getByRole("button", { name: "Open on GitHub" }).isDisabled());
    await page.evaluate(() => { try { localStorage.clear(); } catch {} });
    ok(`${label}: no page errors`, errors.length === 0, errors.join(" | "));
    await ctx.close();
  }
  await browser.close();
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
