import assert from "node:assert/strict";
import test from "node:test";
import { buildControlCenterModalScript } from "../../core/dist/index.js";

const browserTest = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? test : test.skip;

browserTest("the in-app diagnosis only reports healthy for a verified host set", async t => {
  const { chromium } = await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ headless: true, channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.abort());
  const script = buildControlCenterModalScript({ host: "codex", transport: "binding" });
  // An already open client may still have the optimistic summary from rev 13.
  assert.equal(await page.evaluate(script), "ok");
  await page.evaluate(() => { window.__beauticodeControlCenterRev = 13; });
  assert.equal(await page.evaluate(script), "ok");
  assert.equal(await page.evaluate(script), "already-installed");
  assert.equal(await page.locator("#beauticode-control-center").count(), 1);
  for (const [codes, level, count] of [
    [[], "muted", /0 个客户端/],
    [["CLIENT_CDP_DISABLED"], "warn", /0 个健康.*1 个受限/],
    [["OK", "UNVERIFIED", "OK", "CLIENT_CDP_DISABLED", "OK", "OK"], "warn", /4 个健康.*1 个待复查.*1 个受限/],
    [["OK", "CLIENT_CDP_DISABLED"], "warn", /1 个健康.*1 个受限/],
    [["NOT_INSTALLED", "UNSUPPORTED"], "muted", /0 个客户端/],
    [["OK", "NOT_RUNNING", "STARTING"], "warn", /2 个待复查/],
    [["GUARDIAN_FAILED", "UNVERIFIED"], "bad", /1 个需修复/],
    [["OK", "UNKNOWN_CODE", "CLIENT_CDP_DISABLED"], "bad", /1 个健康.*1 个需修复.*1 个受限/],
    [["OK", "CLEARED", "NO_BACKGROUND"], "ok", /3 个健康/],
  ]) {
    await page.goto("about:blank");
    await page.evaluate(values => {
      window.__beauticodeControlCenter = raw => {
        const {id, action} = JSON.parse(raw);
        const hosts = values.map((code, i) => ({
          host: ["codex", "dsh", "workbuddy", "cursor", "doubao", "doubaowork"][i],
          code, reason: "", advice: "", evidence: {},
        }));
        queueMicrotask(() => window.__beauticodeControlCenterReply(id, true, action === "doctor"
          ? {ok:true, report:{hosts}, text:"doc"} : {ok:true, host:"codex", themes:[]}));
      };
    }, codes);
    await page.evaluate(script);
    await page.evaluate(() => window.BeauticodeControlCenter.open({tab:"doctor"}));
    const summary = page.locator("#beauticode-control-center .bcc-doctor-summary");
    await summary.waitFor({state:"visible",timeout:5000});
    assert.equal(await summary.locator(".bcc-status-pill").getAttribute("data-level"), level, codes.join(","));
    assert.match(await summary.locator("strong").innerText(), count);
    assert.equal((await summary.innerText()).includes("环境状态良好"), level === "ok");
    assert.equal(await page.locator(".bcc-doc-card").count(), codes.length);
    const dot = page.locator("[data-bcc-health-dot]");
    assert.equal(await dot.isVisible(), level !== "muted");
    assert.equal(await dot.getAttribute("data-level"), level);
  }
});
