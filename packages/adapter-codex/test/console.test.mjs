import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createConsoleDocument, mountCodexSidebar, loadConsole } from "./console-fixtures.mjs";

test("a previous console revision is replaced on reinjection after Codex UI upgrade", async () => {
  const document = createConsoleDocument();
  const { nav, explore } = mountCodexSidebar(document);
  let stalePlacementCalls = 0;
  const runtime = await loadConsole(document, {
    __beauticodeConsoleLoaded: true,
    __beauticodeConsoleRev: 18,
    __beauticodeControlCenterRev: 13,
    __beauticodeConsolePlace: () => { stalePlacementCalls += 1; },
  });
  runtime.tick();
  assert.equal(stalePlacementCalls, 0);
  assert.equal(document.getElementById("beauticode-console")?.dataset.bcCenterRev, "13");
  assert.equal(document.getElementById("beauticode-console")?.parentElement?.id, nav.id);
  assert.equal(document.getElementById("beauticode-console")?.previousElementSibling?.id, explore.id);
});

test("a superseded console instance is disposed on reinjection", async () => {
  const document = createConsoleDocument();
  mountCodexSidebar(document);
  let disposed = 0;
  const runtime = await loadConsole(document, {
    __beauticodeConsoleRev: 4,
    __beauticodeConsoleDispose: () => { disposed += 1; },
  });
  assert.equal(disposed, 1, "the previous instance must be released before remounting");
  assert.equal(typeof runtime.context.__beauticodeConsoleDispose, "function", "a disposer is left for the next upgrade");
});

test("an older instance without a disposer cannot add a second console to the rail", async () => {
  const document = createConsoleDocument();
  mountCodexSidebar(document);
  const first = await loadConsole(document);
  first.tick();
  const mounted = document.getElementById("beauticode-console");
  assert.ok(mounted, "first instance mounts a console");
  // The upgrade runs in the same page: the mounted instance is older, has no
  // disposer, and keeps re-asserting whatever host it mounted.
  const second = await loadConsole(document, {
    __beauticodeConsoleRev: 1,
    __beauticodeConsolePlace: () => {
      const stale = document.getElementById("beauticode-console");
      if (stale) document.body.append(stale);
    },
  });
  second.tick();
  const hosts = document.documentElement.querySelectorAll("#beauticode-console");
  assert.equal(hosts.length, 1, "two consoles in one rail fight through their observers and wedge the renderer");
  assert.equal(hosts[0], mounted, "the new instance adopts the mounted shell instead of replacing it");
});

test("console mounts below 探索 in the Codex rail", async () => {  const document = createConsoleDocument();
  const { nav, explore } = mountCodexSidebar(document);
  const runtime = await loadConsole(document);

  for (let i = 0; i < 4; i += 1) runtime.tick();

  const host = document.getElementById("beauticode-console");
  assert.equal(host?.parentElement?.id, "codex-rail");
  assert.equal(host?.previousElementSibling, explore);
  assert.equal(nav.children.map((child) => child.id || child.textContent).join(","), "item-新对话,item-Pull Request,item-定时任务,item-插件,item-探索,beauticode-console");
});

test("new Codex rail mounts 背景 after the icon-only Explore dots, not a content action", async () => {
  const document = createConsoleDocument();
  const contentAction = document.createElement("button");
  contentAction.textContent = "探索";
  contentAction._rect = { width: 90, height: 36, left: 700, top: 250, bottom: 286 };
  document.body.append(contentAction);

  const rail = document.createElement("nav");
  rail.id = "codex-rail";
  const home = document.createElement("button");
  home.textContent = "主页";
  rail.append(home);
  const dots = document.createElement("button");
  dots.id = "sidebar-more";
  dots.className = "sidebar-item";
  dots.textContent = "探索"; // New icon-only button exposes this via sr-only text.
  dots._rect = { width: 36, height: 36, left: 32, top: 580, bottom: 616 };
  dots._testColor = "rgba(255, 255, 255, 0.498)";
  rail.append(dots);
  document.body.append(rail);

  const runtime = await loadConsole(document);
  runtime.tick();
  const host = document.getElementById("beauticode-console");
  assert.equal(host?.parentElement?.id, "codex-rail");
  assert.equal(host?.previousElementSibling?.id, "sidebar-more");
  assert.equal(rail.children.filter((node) => node.id === "beauticode-console").length, 1);
  assert.equal(host.querySelector(".bc-trigger").style.color, dots._testColor);
  dots._testColor = "rgba(20, 20, 20, 0.55)";
  runtime.tick();
  assert.equal(host.querySelector(".bc-trigger").style.color, dots._testColor);
});

test("console remounts after the rail wipes the 背景 entry", async () => {
  const document = createConsoleDocument();
  const { nav, explore } = mountCodexSidebar(document);
  const source = await fs.readFile(
    new URL("../src/renderer/console.js", import.meta.url),
    "utf8",
  );
  const ticks = [];
  const context = {
    window: null,
    document,
    crypto: { randomUUID: () => "test-id" },
    MutationObserver: class {
      observe() {}
    },
    addEventListener() {},
    innerHeight: 800,
    setInterval: (fn) => {
      ticks.push(fn);
      return ticks.length;
    },
    getComputedStyle: (el) => ({ display: el?.style?.display || "block" }),
  };
  context.window = context;
  context.globalThis = context;
  context.window.__beauticodeBridgePending = new Map();
  vm.runInNewContext(source, context);
  for (const fn of ticks) fn();
  const first = document.getElementById("beauticode-console");
  assert.equal(first?.previousElementSibling, explore);
  first.remove();
  assert.equal(document.getElementById("beauticode-console"), null);
  vm.runInNewContext(source, context);
  for (const fn of ticks) fn();
  const again = document.getElementById("beauticode-console");
  assert.equal(again?.parentElement?.id, "codex-rail");
  assert.equal(again?.previousElementSibling, explore);
  assert.equal(
    nav.children.map((child) => child.id || child.textContent).join(","),
    "item-新对话,item-Pull Request,item-定时任务,item-插件,item-探索,beauticode-console",
  );
});

test("console pop keeps DSH 背景清单 controls", async () => {
  const document = createConsoleDocument();
  mountCodexSidebar(document);
  await loadConsole(document);

  const pop = document.getElementById("beauticode-console-pop");
  assert.match(pop.innerHTML, /背景清单/);
  assert.match(pop.innerHTML, /导入图片/);
  assert.match(pop.innerHTML, /导入视频/);
  assert.match(pop.innerHTML, /打开皮肤中心/);
  assert.match(pop.innerHTML, /class="bc-dim-slider"/);
  assert.match(pop.innerHTML, /恢复默认/);
  assert.equal(pop.querySelector(".bc-dim-value")?.textContent, "自动");
  assert.match(pop.innerHTML, /class="bc-dim-slider bc-blur-slider"/);
  assert.equal(pop.querySelector(".bc-blur-value")?.textContent, "关");
  // The panel control is gone: reading chrome stays transparent by design.
  assert.doesNotMatch(pop.innerHTML, /bc-surface-slider/);
  assert.equal(pop.querySelectorAll(".bc-dim").length, 2, "only brightness and blur remain");
});

test("console wires dim API and opens gallery overlay", async () => {
  const consoleSource = await fs.readFile(
    new URL("../src/renderer/console.js", import.meta.url),
    "utf8",
  );
  const gallerySource = await fs.readFile(
    new URL("../src/renderer/gallery.js", import.meta.url),
    "utf8",
  );
  assert.match(consoleSource, /BeauticodeBackgroundDim/);
  assert.match(consoleSource, /BeauticodeBackgroundBlur/);
  assert.doesNotMatch(consoleSource, /BeauticodeBackgroundSurface/);
  assert.match(consoleSource, /--bc-bg-blur/);
  // The brightness row renames itself with host appearance: white veil in light,
  // shadow in dark.
  assert.match(consoleSource, /isLightTone\(\) \? "亮度" : "阴影"/);
  // place() must stay bounded: it runs per childList mutation and forces layout.
  assert.match(consoleSource, /PLACE_MAX_INSERTS/);
  assert.match(consoleSource, /if \(disposed\) return;/);
  assert.match(consoleSource, /data-bc-ui/);
  assert.match(gallerySource, /data-bc-ui/);
  assert.match(consoleSource, /BeauticodeGallery\.open/);
  assert.doesNotMatch(consoleSource, /Codex 无法打开远程皮肤中心/);
  assert.match(gallerySource, /window\.BeauticodeGallery = \{ open, close \}/);
  assert.match(gallerySource, /\/__beauticode\/ui\/gallery\/catalog/);
});
