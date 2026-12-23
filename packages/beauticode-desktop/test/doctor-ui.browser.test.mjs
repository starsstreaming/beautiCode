import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const module = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
test("Doctor refreshes and copies only the redacted diagnostic report", { skip: !module }, async t => {
  const { chromium } = await import(module);
  const browser = await chromium.launch({ headless: true, channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { window.copied = text; } } });
  });
  const report = { schema: "beauticode.doctor/v1", node: "24", version: "1.1.0-rc.0", hosts: [
    { host: "codex", code: "RUNTIME_DIFFERENT", reason: "更新组件", advice: "关闭客户端", evidence: {} },
  ] };
  let calls = 0;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1);
    if (name === "diagnosis") {
      calls++;
      return route.fulfill({ json: report });
    }
    if (name === "library") return route.fulfill({ json: { host: "codex", customRoot: false,
      themes: [{ id: "theme-1", name: "private-name", current: true, missing: true, local: true, relinkable: true },
        { id: "theme-2", name: "video", missing: true, local: true, relinkable: false }] } });
    if (!["doctor.html","doctor.css","doctor.js","relink.js"].includes(name)) return route.abort();
    const body = await fs.readFile(new URL("../src/manager/" + name, import.meta.url));
    return route.fulfill({ body, contentType: name.endsWith(".js") ? "text/javascript" :
      name.endsWith(".html") ? "text/html; charset=utf-8" : "text/css" });
  });
  await page.goto("http://127.0.0.1/doctor.html");
  await page.getByText("运行时不一致").waitFor();
  await page.locator("#copy").click();
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.copied)), report);
  await page.locator("#refresh").click();
  await page.waitForSelector("#refresh:enabled");
  assert.equal(calls, 2);
  assert.equal(await page.getByText("复制修复命令").count(), 1);
  await page.getByText("复制修复命令").click();
  assert.equal(await page.evaluate(() => window.copied), 'beauticode-desktop themes relink --host codex --id theme-1 --file "新文件路径"');
});
