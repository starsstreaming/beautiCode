import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openLibrary } from "../src/theme-library.mjs";
import { serveManager } from "../src/theme-server.mjs";

const mod = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
test("real local manager and read-only Doctor render at desktop and compact sizes", { skip: !mod }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-web-"));
  const store = openLibrary("codex", path.join(temp, "host"));
  const { chromium } = await import(mod);
  const browser = await chromium.launch({ headless: true, channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge" });
  t.after(async () => { await browser.close(); await fs.rm(temp, { recursive: true, force: true }); });
  const screenshots = process.env.BEAUTICODE_MANAGER_SCREENSHOTS;
  if (screenshots) await fs.mkdir(screenshots, { recursive: true });
  const capture = async (page, name) => {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "overflow in " + name);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, name + ".png") });
  };
  const diagnose = async () => ({
    version: "1.1.0-rc.0", node: process.versions.node,
    hosts: ["codex","dsh","workbuddy","cursor","doubao","doubaowork"].map((host, i) => ({
      host, code: i ? "NOT_CONFIGURED" : "RUNTIME_DIFFERENT", actionRequired: true,
      updateRecommended: !i, reason: i ? "尚未配置背景。" : "当前守护组件与本机包版本不一致。",
      advice: i ? "按需安装该客户端的背景组件。" : "退出客户端后更新组件并再次检测。",
      evidence: { theme: i ? "unknown" : "present" },
    })),
  });
  const { server, url } = await serveManager(store, "codex", { diagnose });
  t.after(() => server.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(url);
  await page.getByText(/主题库为空/).waitFor();
  await capture(page, "empty-light");
  await assert.rejects(fs.stat(store.paths.root), { code: "ENOENT" });
  const imagePath = fileURLToPath(new URL("../../../assets/themes/internal-beyond/bg-canvas-4k.webp", import.meta.url));
  await store.commitImport({ type: "image", imagePath, source: "local" });
  for (let i = 0; i < 20; i++) await store.saveCurrentTheme(i === 0 ? "A".repeat(80) : "雨窗  " + (i + 1));
  await page.locator("#refresh-button").click();
  await page.waitForFunction(() => document.querySelectorAll(".theme-card canvas[data-ready]").length >= 6);
  await capture(page, "library-light");
  await page.locator(".card-select").first().check();
  await page.locator("#batch-favorite").click();
  await page.waitForSelector(".badge.favorite");
  const first = (await store.listSavedThemes())[0];
  assert.equal(JSON.parse(await fs.readFile(path.join(first.path, "theme.json"))).favorite, true);
  for (const scale of [1.25, 1.5]) {
    const small = await browser.newPage({ viewport: { width: 390, height: 760 }, deviceScaleFactor: scale, colorScheme: "dark" });
    await small.goto(url);
    await small.waitForSelector(".theme-card");
    await capture(small, "compact-" + scale);
    await small.goto(url + "doctor.html");
    await small.waitForSelector("article");
    await capture(small, "doctor-" + scale);
    await small.close();
  }
  await page.goto(url + "doctor.html");
  await page.waitForSelector("article");
  assert.equal(await page.locator("article").count(), 6);
  await page.locator("#refresh").click();
  await page.getByText(/上次检测/).waitFor();
  await capture(page, "doctor-light");
  assert.deepEqual(errors, []);
});
