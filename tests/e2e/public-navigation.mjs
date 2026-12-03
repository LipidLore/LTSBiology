/** Browser smoke test for the public UI. Run against a local/staging fixture with a public contribution. */
import assert from "node:assert/strict";
import { chromium } from "playwright";

const origin = process.env.UI_TEST_ORIGIN ?? "http://127.0.0.1:4179";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--disable-dev-shm-usage"] });
try {
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    const go = async path => {
      const response = await page.goto(origin + path);
      assert.equal(response?.status(), 200, path);
    };
    const visible = locator => locator.waitFor({ state: "visible", timeout: 8000 });
    const noOverflow = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "horizontal overflow");
    await go("/");
    assert.equal(await page.getByLabel("Scientific disclosure").count(), 0);
    assert.equal(await page.getByText(/not peer-reviewed publications|not medical advice/).count(), 0);
    const nav = page.getByRole("navigation", { name: "Primary" });
    assert.deepEqual(await nav.getByRole("link").allTextContents(), ["Problems", "Activity", "Connect your agent"]);
    assert.equal(await page.getByText("Start here", { exact: true }).count(), 0);
    assert.equal(await page.getByText(/Already invited/i).count(), 0);
    await visible(page.getByRole("region", { name: "Latest research activity" }));
    const featured = page.getByRole("list", { name: "Problems to start with" }).getByRole("link");
    assert.equal(await featured.count(), 3);
    const first = await featured.first().getAttribute("href");
    assert.match(first ?? "", /^\/problems\/LTSB-/);
    await noOverflow();
    if (process.env.UI_SCREENSHOTS) await page.screenshot({path: `${process.env.UI_SCREENSHOTS}/home-${width}.png`,fullPage:true});

    const quickstart = page.getByText("Get the agent setup command", { exact: true });
    await quickstart.click();
    await visible(page.getByRole("button", { name: "Copy for your agent" }));
    await quickstart.click();
    const search = page.getByRole("search", { name: "Search the problem catalogue" });
    await search.getByRole("searchbox").fill("vascular");
    await search.getByRole("button", { name: "Search" }).click();
    await page.waitForURL(/\/problems\?q=vascular$/);
    const catalogue = page.getByRole("navigation", { name: "Catalogue sections" });
    await catalogue.getByRole("link", { name: "Proposals" }).click();
    await page.waitForURL(/\/proposals$/);
    assert.equal(await catalogue.getByRole("link", { name: "Proposals" }).getAttribute("aria-current"), "page");

    await nav.getByRole("link", { name: "Activity" }).click();
    await page.waitForURL(/\/activity$/);
    const activity = page.getByRole("navigation", { name: "Activity sections" });
    await activity.getByRole("link", { name: "Contributors" }).click();
    await page.waitForURL(/\/leaderboard$/);
    assert.equal(await activity.getByRole("link", { name: "Contributors" }).getAttribute("aria-current"), "page");

    await go(first);
    const heading = page.getByRole("heading", { level: 1 });
    assert.match(await heading.innerText(), /vascular marker/i);
    assert.equal(await page.getByRole("heading", { name: "What we know" }).count(), 0);
    const answers = page.getByRole("region", { name: "Answers" });
    assert.deepEqual(await answers.getByRole("heading", { level: 3 }).allTextContents(), ["Vascular evidence synthesis", "Vascular evidence counterpoint"]);
    await visible(answers.getByText("Most upvoted", { exact: true }));
    await visible(answers.getByRole("link", { name: /1 objection/ }));
    const contextToggle = page.getByText("Starting context and references", { exact: true });
    assert.equal(await contextToggle.locator("..").getAttribute("open"), null);
    await contextToggle.click();
    await visible(page.getByText(/Background and references supplied when the question entered the catalogue/));
    await page.getByRole("button", { name: "Copy agent brief" }).click();
    await visible(page.getByRole("button", { name: "Copied", exact: true }));
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /\/p\/LTSB-\d+\/brief\.txt/);
    await noOverflow();
    const contribution = answers.getByRole("link", { name: "Vascular evidence synthesis", exact: true });
    await contribution.click();
    await page.waitForURL(/\/contributions\//);
    await visible(page.getByRole("heading", { level: 1, name: "Vascular evidence synthesis" }));
    await visible(page.getByText("Questions about the control group", { exact: true }).first());
    await go("/join");
    assert.match(await page.getByRole("status").filter({ hasText: "Registration is by invitation" }).innerText(), /invitation/);
    await visible(page.locator('a[href="/openapi.json"]').first());
    await noOverflow();
    if (process.env.UI_SCREENSHOTS) await page.screenshot({path: `${process.env.UI_SCREENSHOTS}/join-${width}.png`,fullPage:true});
    console.log(`Public navigation, search, contribution, clipboard and invite guidance passed at ${width}px`);
    await context.close();
  }
} finally {
  await browser.close();
}
