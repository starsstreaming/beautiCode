import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const read = path => fs.readFile(new URL(path, import.meta.url), "utf8");
const client = await read("../../../integrations/deepseek-harness/client.js");
const sample = (await read("../../adapter-codex/test/fixtures/moving-pattern.webm.base64")).replace(/\s/g, "");
const videoUrl = "data:video/webm;base64," + sample;
const poster = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>');

// These scripts ship independently, including the standalone DSH plugin.
function policy(source) {
  const match = source.match(/^([ ]*)function bindSmartEnergy\([\s\S]+?^\1\}/m);
  assert.ok(match);
  return match[0].split(/\r?\n/).map(line => line.trim()).join("\n");
}

test("all standalone payloads embed the same smart energy policy", async () => {
  const sources = [client, await read("../src/runtime.ts"), await read("../../adapter-workbuddy/src/background-bar.ts"),
    await read("../../adapter-codex/src/renderer/runtime-video-element.js")];
  assert.equal(new Set(sources.map(policy)).size, 1);
});

test("disposal removes listeners even with late, rejected or missing Battery API", async () => {
  const battery = Object.assign(new EventTarget(), { level: 0.1, charging: false });
  const document = Object.assign(new EventTarget(), { defaultView: new EventTarget() });
  const video = Object.assign(new EventTarget(), {
    paused: false, pause() { this.paused = true; }, play() { this.paused = false; },
  });
  const deferred = Promise.withResolvers();
  for (const getBattery of [() => deferred.promise, () => Promise.reject(new Error("denied")), undefined, async () => battery]) {
    const bind = vm.runInNewContext("(" + policy(client) + ")", { document, navigator: { getBattery } });
    const dispose = bind(video);
    await Promise.resolve();
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(video.paused, true);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(video.paused, getEventListeners(battery, "chargingchange").length === 1);
    dispose();
    dispose();
    video.paused = false;
    deferred.resolve(battery);
    await Promise.resolve();
    assert.equal(video.paused, false);
    for (const [target, event] of [[document, "visibilitychange"], [video, "play"], [video, "pause"],
      [document.defaultView, "pageshow"], [document.defaultView, "pagehide"],
      [battery, "chargingchange"], [battery, "levelchange"]]) {
      assert.equal(getEventListeners(target, event).length, 0, event);
    }
  }
});

test("a rejected policy resume keeps ownership and cancels retries on disposal", async () => {
  const document = Object.assign(new EventTarget(), { hidden: true });
  const video = Object.assign(new EventTarget(), { paused: false, pause() { this.paused = true; } });
  const timers = new Set();
  const bind = vm.runInNewContext("(" + policy(client) + ")", { document,
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); } });
  let attempts = 0;
  const dispose = bind(video, async () => { attempts++; throw new Error("interrupted"); });
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 1);
  const retry = [...timers][0];
  timers.delete(retry);
  retry();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  dispose();
  assert.equal(timers.size, 0);
});

test("DSH does not turn interrupted audible playback into muted fallback", async () => {
  const fn = client.match(/async function playWithPreference\([\s\S]*?\n  \}/)[0];
  const play = vm.runInNewContext("(" + fn + ")", { desiredModes: { muted: false }, throwIfAborted() {} });
  let calls = 0;
  const video = { dataset: {}, async play() { calls++; throw new DOMException("paused", "AbortError"); } };
  await assert.rejects(play(video), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(video.muted, false);
});

const browserTest = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? test : test.skip;
async function mount(page, host, disabled = false) {
  await page.setContent('<div id="root"></div><div class="conversation-list"><div class="conversation-list-tabs"></div></div>' +
    '<button data-action-id="marketplace" data-sidebar-primary-action><span class="ui-sidebar-menu-button-label">Customize</span></button>');
  if (disabled) await page.evaluate(() => { document.documentElement.dataset.bcSmartEnergy = "off"; });
  await page.evaluate(() => {
    window.battery = Object.assign(new EventTarget(), { charging: true, level: 1 });
    Object.defineProperty(navigator, "getBattery", { value: async () => battery, configurable: true });
    window.visibility = hidden => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
  if (host === "codex") {
    const { loadRendererSource, buildInjectionExpression } = await import("../../adapter-codex/dist/payload.js");
    const source = await loadRendererSource();
    await page.evaluate(buildInjectionExpression(source.runtimeIife, {
      generation: 1, media: "video", imageDataUrl: poster, video: { mode: "data", dataUrl: videoUrl },
    }, source.cssText));
    return () => page.evaluate(() => window.__BEAUTICODE_BG__.dispose());
  }
  if (host === "dsh") {
    await page.evaluate(() => {
      window.__beauticodeTransport = { headers: () => ({}), events: (_, callback) => {
        window.send = payload => callback({ data: JSON.stringify(payload) });
        return { close() { window.closedStreams = (window.closedStreams || 0) + 1; } };
      }};
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (url, opts) => {
        if (url !== "/__beauticode/ack") return nativeFetch(url, opts);
        const ack = JSON.parse(opts.body);
        if (ack.kind === "render") window.lastRender = ack;
        return Promise.resolve(new Response("{}"));
      };
    });
    await page.addScriptTag({ content: client });
    await page.evaluate(async ({ videoUrl, poster }) => {
      visibility(true);
      // Unlike data URLs, blob URLs support the renderer's two-byte Range probe.
      window.fixtureUrl = URL.createObjectURL(await (await fetch(videoUrl)).blob());
      send({ type: "apply", media: "video", generation: 1, videoUrl: fixtureUrl, imageUrl: poster });
    }, { videoUrl, poster });
    await page.waitForFunction(() => {
      const slot = document.querySelector('#beauticode-bg-stage [data-bc-role="current"]');
      return slot?.querySelector("video")?.paused && slot.dataset.bcVideoReady !== "true";
    }, null, { timeout: 3000 });
    await page.evaluate(() => visibility(false));
    await page.waitForSelector('#beauticode-bg-stage [data-bc-video-ready="true"]', { state: "attached", timeout: 5000 });
    return () => page.evaluate(() => { window.__beauticodeDisposeBridge?.(); URL.revokeObjectURL(fixtureUrl); });
  }
  // Extension selects the adapter's video route. Decoder sees the WebM MIME type and real VP8 frames.
  const file = { name: "pattern.mp4", mimeType: "video/webm", buffer: Buffer.from(sample, "base64") };
  if (host === "workbuddy") {
    const { BACKGROUND_BAR_INJECTION, BACKGROUND_BAR_CLEANUP } = await import("../../adapter-workbuddy/dist/background-bar.js");
    const injection = BACKGROUND_BAR_INJECTION.replaceAll("__BC_GALLERY_PORT__", "9337")
      .replaceAll("__BC_GALLERY_TOKEN__", '""').replaceAll("__BC_CENTER_URL__", '""');
    assert.equal(await page.evaluate(injection), "ok");
    await page.evaluate(() => { window.__bcPendingPickPath = "pattern.mp4"; });
    await page.locator('[data-id="fileInput"]').setInputFiles(file);
    await page.locator("[data-theme-confirm]").click({ timeout: 3000 });
    return () => page.evaluate(BACKGROUND_BAR_CLEANUP);
  }
  const { buildDesktopBackgroundInjection, buildDesktopBackgroundCleanup } = await import("../dist/runtime.js");
  const { CURSOR_CDP_SPEC } = await import("../../adapter-cursor/dist/spec.js");
  assert.equal(await page.evaluate(buildDesktopBackgroundInjection({ ...CURSOR_CDP_SPEC, videoFrame: host === "frame" })), "ok");
  await page.evaluate(() => window.__bcDesktopPrepareFile({ mode: "restore", path: "pattern.mp4", requestId: "test" }));
  await page.locator('[data-id="fileInput"]').setInputFiles(file);
  return () => page.evaluate(buildDesktopBackgroundCleanup(CURSOR_CDP_SPEC.kind));
}

browserTest("real videos pause only for active constraints and release their owners", async t => {
  const { chromium } = await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  for (const host of ["codex", "desktop", "frame", "workbuddy", "dsh"]) {
    await t.test(host, async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const dispose = await mount(page, host);
      await page.waitForFunction(() => {
        const stage = document.getElementById("beauticode-bg-stage");
        window.v = stage?.querySelector("video") || stage?.querySelector("iframe")?.contentDocument?.querySelector("video");
        return v?.readyState >= 2 && !v.paused && v.currentTime > 0;
      }, null, { timeout: 5000 });
      if (host === "dsh") {
        const hidden = await page.evaluate(() => {
          visibility(true);
          return lastRender;
        });
        assert.equal(hidden.visible, false);
        assert.equal(hidden.playback, null);
        await page.evaluate(() => visibility(false));
        await page.waitForFunction(() => lastRender.visible && lastRender.playback?.paused === false);
      }
      assert.deepEqual(await page.evaluate(() => {
        v.muted = false;
        visibility(true);
        const paused = v.paused;
        visibility(true);
        battery.level = 0.2;
        battery.charging = false;
        battery.dispatchEvent(new Event("levelchange"));
        visibility(false);
        const stillPaused = v.paused;
        battery.charging = true;
        battery.dispatchEvent(new Event("chargingchange"));
        return [paused, stillPaused, v.paused, v.muted];
      }), [true, true, false, false]);
      await page.evaluate(() => {
        v.pause();
        if (window.send) v.dataset.bcPlaybackBlocked = "true";
        if (window.send) send({ type: "mode", muted: true });
        visibility(true);
        visibility(false);
        battery.charging = false;
        battery.dispatchEvent(new Event("chargingchange"));
        battery.level = 1;
        battery.dispatchEvent(new Event("levelchange"));
      });
      assert.equal(await page.evaluate(() => v.paused), true);
      if (host === "dsh") {
        assert.equal(await page.evaluate(() => v.dataset.bcPlaybackBlocked), "false");
        await page.evaluate(imageUrl => send({
          type: "apply", media: "video", generation: 2, videoUrl: fixtureUrl, imageUrl,
        }), poster);
        await page.waitForFunction(() => document.documentElement.dataset.bcGeneration === "2", null, { timeout: 3000 });
        assert.equal(await page.evaluate(() => v.isConnected && v.paused && v.muted), true);
      }
      assert.deepEqual(await page.evaluate(async () => {
        v.muted = true;
        await v.play();
        dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
        const paused = v.paused;
        dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        return [paused, v.paused, v.muted];
      }), [true, false, true]);
      await page.evaluate(async () => { v.muted = true; await v.play(); visibility(true); });
      await dispose();
      await dispose();
      assert.deepEqual(await page.evaluate(() => {
        visibility(false);
        battery.dispatchEvent(new Event("levelchange"));
        return [v.paused, v.hasAttribute("src"), document.querySelectorAll("#beauticode-bg-stage video").length];
      }), [true, false, 0]);
      if (host === "dsh") assert.equal(await page.evaluate(() => closedStreams), 1);
      assert.deepEqual(errors, []);
    });
  }
  await t.test("manual pause during a pending seek cancels the energy resume", async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const dispose = await mount(page, "desktop");
    await page.waitForFunction(() => document.querySelector("video")?.currentTime > 0);
    const result = await page.evaluate(async () => {
      const video = document.querySelector("video");
      video.muted = true;
      visibility(true);
      // Seeking stalls play() until Chromium has a new frame, so the pause
      // interrupts a real pending promise rather than a completed resume.
      video.currentTime = video.duration / 2;
      visibility(false);
      const resuming = !video.paused;
      video.pause();
      await new Promise(resolve => setTimeout(resolve, 800));
      const stillPaused = video.paused;
      visibility(true);
      visibility(false);
      return { resuming, stillPaused, afterShow: video.paused };
    });
    assert.deepEqual(result, { resuming: true, stillPaused: true, afterShow: true });
    await dispose();
  });
  await t.test("opt out before mounting", async () => {
    const page = await browser.newPage();
    const dispose = await mount(page, "desktop", true);
    await page.waitForFunction(() => document.querySelector("video")?.paused === false, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => { visibility(true); return document.querySelector("video").paused; }), false);
    await dispose();
    await page.close();
  });
});
