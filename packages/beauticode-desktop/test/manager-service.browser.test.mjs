import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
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

test("custom-root repair commands cannot silently modify the default library", { skip: !mod }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-root-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url));
  const env = { ...process.env, APPDATA: temp, XDG_CONFIG_HOME: temp };
  const root = path.join(temp, "isolated library");
  const live = path.join(temp, "beauticode");
  const missing = path.join(temp, "gone.png");
  const state = JSON.stringify({ themes: [{ id: "same", name: "Test", type: "image", path: missing }] });
  for (const dir of [live, root]) {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "state.json"), state);
  }
  const { chromium } = await import(mod);
  const browser = await chromium.launch({ headless: true, channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { window.copied = text; } } });
  });
  await page.route("**/diagnosis", route => route.fulfill({ json: { hosts: [] } }));
  for (const [entry, command] of [["themes", "manage"], ["doctor", "--ui"]]) {
    const child = spawn(process.execPath, [cli, entry, command, "--host", "workbuddy", "--root", root],
      { env, windowsHide: true });
    t.after(() => { child.kill(); });
    const [stdout] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
    const url = stdout.toString().trim().split("\n").pop();
    const library = await (await fetch(new URL("./library", url))).json();
    assert.ok(!JSON.stringify(library).includes("isolated library"));
    await page.goto(url);
    if (entry === "themes") {
      await page.locator(".card-title").first().click();
      await page.locator("#relink-copy").click();
      assert.match(await page.evaluate(() => window.copied), /--root "ROOT" --id same --file PATH$/);
      assert.equal(await page.locator("#relink-confirm-copy").count(), 0);
      await page.locator(".card-actions button").first().click();
      await page.waitForSelector(".badge.favorite");
      assert.equal(await page.locator("#relink-confirm-copy").count(), 0);
      await page.locator("#relink-file").fill("replacement.png");
      await page.locator("#relink-copy").click();
    } else {
      await page.getByText("复制修复命令").click();
    }
    const copied = await page.evaluate(() => window.copied);
    assert.match(copied, /^beauticode-desktop themes relink --host workbuddy --root "ROOT" --id same --file /);
    assert.doesNotMatch(copied, /--confirm|isolated library/);
  }
  const file = fileURLToPath(new URL("../../../assets/themes/internal-beyond/bg-canvas-4k.webp", import.meta.url));
  const relink = dir => execFileSync(process.execPath,
    [cli, "themes", "relink", "--host", "workbuddy", "--root", dir, "--id", "same", "--file", file, "--confirm"],
    { env, windowsHide: true, stdio: "pipe" });
  assert.throws(() => relink("ROOT"), /本地绝对目录/);
  relink(root);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, "state.json"))).themes[0].path, file);
  assert.equal(await fs.readFile(path.join(live, "state.json"), "utf8"), state);
});

test("manager preserves detail drafts and distinguishes post-commit read failure in browser", { skip: !mod }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-repro-"));
  const store = openLibrary("workbuddy", temp);
  await fs.writeFile(store.stateFile, JSON.stringify({
    themes: [
      { id: "a", name: "original", type: "image", tags: ["旧"], path: path.join(temp, "missing-a.png") },
      { id: "b", name: "second", type: "image", tags: ["二"], path: path.join(temp, "missing-b.png") },
    ],
  }));
  const { chromium } = await import(mod);
  const browser = await chromium.launch({ headless: true, channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge" });
  const { server, url } = await serveManager(store, "workbuddy");
  const origRead = fs.readFile;
  const origRename = fs.rename;
  t.after(async () => {
    fs.readFile = origRead;
    fs.rename = origRename;
    await browser.close();
    server.closeAllConnections?.();
    server.close();
    await fs.rm(temp, { recursive: true, force: true });
  });

  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  await page.goto(url);
  await page.locator('.theme-card[data-id="a"] .card-title').click();

  const nameField = page.locator("#detail-name");
  const tagsField = page.locator("#detail-tags");
  const favoriteField = page.locator("#detail-favorite");
  await nameField.fill("draft");
  await tagsField.fill("草稿, 标签");
  await favoriteField.check();

  for (const act of [
    () => page.fill("#search-input", "orig"),
    () => page.selectOption("#sort-select", "name-asc"),
    () => page.selectOption("#filter-type", "image"),
    () => page.check("#select-all"),
    () => page.fill("#search-input", "no-match"),
    () => page.fill("#search-input", ""),
  ]) {
    await act();
    assert.equal(await nameField.inputValue(), "draft");
    assert.equal(await tagsField.inputValue(), "草稿, 标签");
    assert.equal(await favoriteField.isChecked(), true);
  }

  // Guard across id
  await page.locator('.theme-card[data-id="b"] .card-title').click();
  assert.equal(await nameField.inputValue(), "second");
  assert.equal(await favoriteField.isChecked(), false);

  // Repro post-commit read failure
  await page.locator('.theme-card[data-id="a"] .card-title').click();
  let committed = false;
  let fault = false;
  fs.rename = async (...args) => {
    const res = await origRename(...args);
    if (args[1] === store.stateFile) committed = true;
    return res;
  };
  fs.readFile = async (...args) => {
    if (committed && args[0] === store.stateFile && !fault) {
      fault = true;
      throw new Error("test post-commit refresh failure");
    }
    return origRead(...args);
  };

  await nameField.fill("persisted");
  const saveResPromise = page.waitForResponse(r => r.url().endsWith("/change"));
  const saveButton = page.getByRole("button", { name: "保存信息", exact: true });
  await saveButton.click();
  const saveRes = await saveResPromise;
  assert.equal(saveRes.status(), 200);
  assert.equal(fault, true);
  assert.equal(JSON.parse(await origRead(store.stateFile, "utf8")).themes[0].name, "persisted");
  await page.locator("#banner.error").waitFor();
  const statusText = await page.textContent("#status-message");
  const bannerText = await page.textContent("#banner");
  assert.match(statusText, /已保存/);
  assert.doesNotMatch(statusText, /未提交/);
  assert.doesNotMatch(bannerText, /未提交/);
  assert.equal(await saveButton.isDisabled(), true);
  assert.equal(await page.locator("#batch-favorite").isDisabled(), true);
  const favoriteButton = page.locator('.theme-card[data-id="a"] [data-mutation="favorite"]');
  assert.equal(await favoriteButton.isDisabled(), true);
  await page.selectOption("#sort-select", "name-desc");
  assert.equal(await favoriteButton.isDisabled(), true);

  // Recover via refresh
  await page.locator("#refresh-button").click();
  await page.waitForFunction(() => !document.querySelector("#refresh-button").disabled && !document.querySelector("#banner.error"));
  assert.equal(await nameField.inputValue(), "persisted");
  assert.equal(await saveButton.isDisabled(), false);
  assert.equal(await favoriteButton.isDisabled(), false);

  // Guard across revision
  await nameField.fill("stale-draft");
  const currentState = JSON.parse(await origRead(store.stateFile, "utf8"));
  currentState.themes[0].name = "external-revision";
  await fs.writeFile(store.stateFile, JSON.stringify(currentState));
  await page.locator("#refresh-button").click();
  await page.waitForFunction(() => document.getElementById("detail-name")?.value === "external-revision");

  await page.route("**/change", route => route.abort());
  await nameField.fill("ambiguous");
  await saveButton.click();
  await page.waitForFunction(() => document.querySelector("#status-message").textContent.includes("不确定"));
  assert.equal(await saveButton.isDisabled(), true);
  assert.equal(await nameField.inputValue(), "ambiguous");
});

test("drafts survive unrelated edits, card switches and an ambiguous batch request", { skip: !mod }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-drafts-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = openLibrary("workbuddy", root);
  const themes = ["one", "two"].map(id => ({ id, name: id, type: "image", path: path.join(root, id + ".png") }));
  await fs.writeFile(store.stateFile, JSON.stringify({ themes }));
  const { server, url } = await serveManager(store, "workbuddy");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { chromium } = await import(mod);
  const browser = await chromium.launch({ channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(url);
  const card = id => page.locator('.theme-card[data-id="' + id + '"]');
  const name = page.locator("#detail-name");
  await card("one").locator(".card-title").click();
  await name.fill("unsaved one");
  await page.fill("#detail-tags", "draft, tags");
  await page.check("#detail-favorite");
  await card("two").locator('[data-mutation="favorite"]').click();
  await card("two").locator(".badge.favorite").waitFor();
  assert.equal(await name.inputValue(), "unsaved one");
  await card("two").locator(".card-title").click();
  assert.equal(await name.inputValue(), "two");
  await card("one").locator(".card-title").click();
  assert.equal(await name.inputValue(), "unsaved one");
  assert.equal(await page.inputValue("#detail-tags"), "draft, tags");
  assert.equal(await page.isChecked("#detail-favorite"), true);
  assert.equal(JSON.parse(await fs.readFile(store.stateFile)).themes[0].name, "one");

  await card("one").locator(".card-select").check();
  await page.click("#batch-rename");
  await page.fill("#batch-name-input", "batch draft");
  let requests = 0;
  await page.route("**/change", route => { requests++; return route.abort(); });
  await page.click("#batch-save");
  await page.click("#confirm-ok");
  await page.waitForFunction(() => document.querySelector("#status-message").textContent.includes("不确定"));
  assert.equal(await page.inputValue("#batch-name-input"), "batch draft");
  assert.equal(await page.isDisabled("#batch-save"), true);
  await page.click("#refresh-button");
  await page.waitForFunction(() => !document.querySelector("#refresh-button").disabled);
  assert.equal(requests, 1);
  assert.equal(await page.inputValue("#batch-name-input"), "batch draft");
  assert.equal(await page.isDisabled("#batch-save"), false);
});
