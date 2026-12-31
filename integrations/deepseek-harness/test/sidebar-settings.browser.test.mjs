import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

const plugin = new URL("../", import.meta.url);
const browserTest = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? test : test.skip;
browserTest("DSH uses the visible settings button for display:contents and leaves hidden slots alone", async t => {
  const { chromium } = await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ headless: true,
    ...(process.env.BEAUTICODE_BROWSER_CHANNEL ? { channel: process.env.BEAUTICODE_BROWSER_CHANNEL } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", r => r.abort());
  await page.setContent(
    '<aside hidden><div data-slot="sidebar.settings" style="display:contents"><button>hidden</button></div></aside>' +
    '<aside id="visible"><div data-slot="sidebar.settings" style="display:contents">' +
    '<div data-slot="settings.launcher" style="display:contents"><button>设置</button></div></div></aside>'
  );
  await page.addScriptTag({ content: await fs.readFile(new URL("console.js", plugin), "utf8") });
  const row = page.locator("#beauticode-dsh-sidebar-entry");
  const button = page.getByRole("button", { name: "设置", exact: true });
  assert.ok(await button.isVisible());
  assert.equal(await row.count(), 1);
  assert.equal(await page.locator('#visible > #beauticode-dsh-sidebar-entry + [data-slot="sidebar.settings"]').count(), 1);
  assert.ok(await row.isVisible());
  await page.evaluate(() => { document.querySelector("#visible").setAttribute("aria-hidden", "true"); });
  await row.waitFor({ state: "detached", timeout: 3000 });
  await page.evaluate(() => { document.querySelector("#visible").removeAttribute("aria-hidden"); });
  await row.waitFor({ state: "visible", timeout: 3000 });
  await button.evaluate(element => { element.hidden = true; });
  await row.waitFor({ state: "detached", timeout: 3000 });
  await page.locator("#visible").evaluate(el => {
    el.innerHTML = '<div data-slot="sidebar.settings"><button>设置</button></div>';
  });
  await row.waitFor({ state: "visible", timeout: 3000 });
  assert.equal(await row.count(), 1);
});
