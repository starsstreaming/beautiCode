import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BackgroundStore,
  buildControlCenterModalScript,
} from "../../core/dist/index.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function findHeadlessBrowser() {
  const candidates = [
    process.env.BEAUTICODE_TEST_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function runInHeadlessBrowser(t, fnSource) {
  const browser = findHeadlessBrowser();
  if (!browser) {
    t.skip("No headless Edge/Chromium binary found");
    return null;
  }
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b09-edge-"));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
  });
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      ...(process.platform === "linux"
        ? [
            // Only isolated Linux CI fixtures need the runner-specific Chrome flags.
            ...(process.env.GITHUB_ACTIONS === "true"
              ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-crash-reporter",
            "--no-pings",
            "--mute-audio",
          ]
        : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,800",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < 4096) stderr += chunk;
  });
  t.after(async () => {
    try { child.kill(); } catch {}
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  let wsUrl = null;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((item) => item.type === "page");
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(wsUrl, `Headless browser CDP endpoint must become ready (exit=${child.exitCode}, stderr=${stderr.trim().slice(0, 300)})`);
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });
  let seq = 1;
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = seq++;
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === id) {
        ws.removeEventListener("message", onMsg);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalRes = await send("Runtime.evaluate", { expression: fnSource, awaitPromise: true, returnByValue: true });
  if (evalRes.exceptionDetails) throw new Error(evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text);
  return evalRes.result?.value;
}

test("jump to missing media loads the selected host and clears stale search filters", async t => {
  const script = buildControlCenterModalScript({ host: "codex", transport: "binding" });
  const result = await runInHeadlessBrowser(t, `(async () => {
    const scopes = [];
    const themes = ["codex", "cursor", "doubao"].map(host => ({
      id: host, host, name: host, type: "image", tags: [], missing: true, relinkable: true,
    }));
    window.__beauticodeControlCenter = raw => {
      const { id, action, payload } = JSON.parse(raw);
      if (action === "library") scopes.push(payload.scope);
      window.__beauticodeControlCenterReply(id, true, {
        ok: true, themes: payload.scope === "all" ? themes : themes.slice(0, 1),
        report: { hosts: [{ host: "cursor", code: "MEDIA_MISSING" }] },
      });
    };
    ${script}
    window.BeauticodeControlCenter.open({ tab: "doctor" });
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    await tick();
    const input = document.querySelector("[data-bcc-search]");
    input.value = "old filter";
    input.dispatchEvent(new Event("input"));
    document.querySelector("[data-bcc-jump-missing]").click();
    await tick();
    const listed = () => [...document.querySelectorAll("[data-bcc-relink]")].map(b => b.dataset.bccHost);
    const selected = listed();
    document.querySelector('[data-bcc-scope="all"]').click();
    await tick();
    return { selected, all: listed(), scope: scopes[1], query: input.value };
  })()`);
  if (result) assert.deepEqual(result, { selected: ["cursor"], all: ["codex", "cursor", "doubao"], scope: "all", query: "" });
});

test("B09: DOM liveness check on re-inject, host switch, Codex restore, and Desktop/WorkBuddy cleanup leave zero residuals", async (t) => {
  const codexModal = buildControlCenterModalScript({ host: "codex", transport: "binding" });
  const wbModal = buildControlCenterModalScript({ host: "workbuddy", transport: "binding" });
  const { buildDesktopBackgroundCleanup, buildDesktopBackgroundInjection } = await import("../../adapter-desktop-cdp/dist/index.js");
  const { DOUBAOWORK_CDP_SPEC } = await import("../../adapter-doubaowork/dist/index.js");
  const { BACKGROUND_BAR_CLEANUP, BACKGROUND_BAR_INJECTION } = await import("../../adapter-workbuddy/dist/index.js");
  const codexConsole = await fsp.readFile(path.join(repoRoot, "packages/adapter-codex/src/renderer/console.js"), "utf8");

  const out = await runInHeadlessBrowser(
    t,
    `(async () => {
      // 1) Inject Codex Control Center twice
      const r1 = ${codexModal};
      const r2 = ${codexModal};
      const countsAfterDouble = {
        modals: document.querySelectorAll("#beauticode-control-center").length,
        styles: document.querySelectorAll('style[data-beauticode-cc="true"]').length,
        inputs: document.querySelectorAll("#beauticode-cc-preview-input").length,
      };

      // 2) Simulate DOM wipe (e.g. old page restore or SPA root replacement) without calling dispose
      document.querySelectorAll('[id^="beauticode-"]').forEach((n) => n.remove());
      const rAfterWipe = ${codexModal};
      const modalsAfterReinject = document.querySelectorAll("#beauticode-control-center").length;

      // 3) Host switch codex -> workbuddy cleanly replaces instance
      const rSwitch = ${wbModal};
      const hostPill = document.querySelector(".bcc-host-pill")?.textContent || "";
      const modalsAfterSwitch = document.querySelectorAll("#beauticode-control-center").length;

      // 4) Codex console.js full dispose also disposes Control Center & clears load guards
      ${codexConsole};
      window.__beauticodeConsoleDispose();
      const afterConsoleDispose = {
        modals: document.querySelectorAll("#beauticode-control-center").length,
        hasCcGlobal: Boolean(window.BeauticodeControlCenter),
        hasCcRev: "__beauticodeControlCenterRev" in window,
        hasConsoleLoaded: "__beauticodeConsoleLoaded" in window,
      };

      // 5) Desktop CDP inject + cleanup leaves ZERO __bcDesktopControl* residuals
      document.body.innerHTML = '<div id="chat-route-layout" style="width:1000px;height:600px"><div data-testid="sidebar-skills" style="display:flex;width:200px;height:40px"></div></div>';
      const dwInject = ${buildDesktopBackgroundInjection(DOUBAOWORK_CDP_SPEC, "")};
      ${codexModal};
      const dwClean = ${buildDesktopBackgroundCleanup("doubaowork")};
      const desktopResiduals = Object.keys(window).filter((k) => k.startsWith("__bcDesktop"));

      // 6) WorkBuddy inject + cleanup leaves ZERO __bcControl* residuals
      document.body.innerHTML = '<div class="conversation-list"><div class="conversation-list-tabs"><button class="conversation-list-tab-button">会话</button></div></div>';
      const wbInject = ${BACKGROUND_BAR_INJECTION.replaceAll("__BC_GALLERY_TOKEN__", JSON.stringify("test-token")).replaceAll("__BC_CENTER_URL__", JSON.stringify("https://hnnulwh.cn"))};
      ${wbModal};
      const wbClean = ${BACKGROUND_BAR_CLEANUP};
      const wbResiduals = Object.keys(window).filter((k) => k.startsWith("__bcControl") || k === "BeauticodeControlCenter");

      return {
        r1, r2, countsAfterDouble, rAfterWipe, modalsAfterReinject,
        rSwitch, hostPill, modalsAfterSwitch, afterConsoleDispose,
        dwInject, dwClean, desktopResiduals, wbInject, wbClean, wbResiduals,
      };
    })()`,
  );
  if (!out) return;
  assert.equal(out.r1, "ok");
  assert.equal(out.r2, "already-installed");
  assert.deepEqual(out.countsAfterDouble, { modals: 1, styles: 1, inputs: 1 });
  assert.equal(out.rAfterWipe, "ok", "re-inject after DOM wipe must mount fresh modal instead of returning already-installed");
  assert.equal(out.modalsAfterReinject, 1);
  assert.equal(out.rSwitch, "ok");
  assert.equal(out.hostPill, "WorkBuddy");
  assert.equal(out.modalsAfterSwitch, 1);
  assert.deepEqual(out.afterConsoleDispose, { modals: 0, hasCcGlobal: false, hasCcRev: false, hasConsoleLoaded: false });
  assert.equal(out.dwInject, "ok");
  assert.equal(out.dwClean, "cleaned");
  assert.deepEqual(out.desktopResiduals, []);
  assert.equal(out.wbInject, "ok");
  assert.equal(out.wbClean, "cleaned");
  assert.deepEqual(out.wbResiduals, []);
});

test("B10: DoubaoWork and DSH pick visible sidebar anchors across collapse/expand/dual-slots without observer thrashing", async (t) => {
  const { buildDesktopBackgroundInjection } = await import("../../adapter-desktop-cdp/dist/index.js");
  const { DOUBAOWORK_CDP_SPEC } = await import("../../adapter-doubaowork/dist/index.js");
  const dshConsole = await fsp.readFile(path.join(repoRoot, "integrations/deepseek-harness/console.js"), "utf8");

  const out = await runInHeadlessBrowser(
    t,
    `(async () => {
      const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
      let openedCount = 0;
      window.BeauticodeControlCenter = { open: () => { openedCount += 1; return true; } };

      // === Part A: DoubaoWork hidden skills -> visible footer fallback -> expand skills -> collapse ===
      document.body.innerHTML =
        '<div id="chat-route-layout" style="display:flex;width:1000px;height:600px">' +
          '<aside id="dw-side" style="width:240px;height:600px">' +
            '<div id="skills-box" data-testid="sidebar-skills" style="display:none;width:200px;height:40px"></div>' +
            '<div id="footer-box" style="display:flex;width:200px;height:40px">' +
              '<button id="footer-set" data-testid="sidebar_footer_setting_entry" style="width:32px;height:32px">设置</button>' +
            '</div>' +
          '</aside>' +
        '</div>';

      let mutations = 0;
      const mo = new MutationObserver(() => { mutations += 1; });
      mo.observe(document.body, { childList: true, subtree: true });

      const dwRes = ${buildDesktopBackgroundInjection(DOUBAOWORK_CDP_SPEC, "")};
      await wait(60);
      const dwBtnId = "beauticode-doubaowork-background-quick-entry";
      const dwInFooter = document.getElementById(dwBtnId)?.parentElement?.id === "footer-box";
      const dwUnique1 = document.querySelectorAll("#" + dwBtnId).length;
      const mutationsAfterInit = mutations;
      await wait(80);
      const dwSettled = mutations === mutationsAfterInit;

      // Click footer entry opens Control Center
      document.getElementById(dwBtnId).click();
      const openedFromFooter = openedCount;

      // Expand skills -> moves to skills-box
      document.getElementById("skills-box").style.display = "flex";
      await wait(60);
      const dwInSkills = document.getElementById(dwBtnId)?.parentElement?.id === "skills-box";
      const dwUnique2 = document.querySelectorAll("#" + dwBtnId).length;

      // Collapse skills -> returns to footer-box
      document.getElementById("skills-box").style.display = "none";
      await wait(60);
      const dwBackToFooter = document.getElementById(dwBtnId)?.parentElement?.id === "footer-box";
      mo.disconnect();

      // === Part B: DSH dual [data-slot="sidebar.settings"] (slot0 hidden, slot1 visible) ===
      document.body.innerHTML =
        '<div id="dsh-rail-hidden" style="display:none;width:220px;height:500px">' +
          '<div id="slot-0" data-slot="sidebar.settings" style="width:180px;height:36px"><button>设置0</button></div>' +
        '</div>' +
        '<div id="dsh-rail-visible" style="display:flex;flex-direction:column;width:220px;height:500px">' +
          '<div id="slot-1" data-slot="sidebar.settings" style="width:180px;height:36px"><button>设置1</button></div>' +
        '</div>';

      let dshMutations = 0;
      const dshMo = new MutationObserver(() => { dshMutations += 1; });
      dshMo.observe(document.body, { childList: true, subtree: true });

      window.fetch = async () => new Response(JSON.stringify({ ok: true, themes: [] }), { status: 200 });
      ${dshConsole};
      await wait(60);
      const dshEntry = document.getElementById("beauticode-dsh-sidebar-entry");
      const dshInVisibleRail = dshEntry?.parentElement?.id === "dsh-rail-visible";
      const dshBeforeSlot1 = dshEntry?.nextElementSibling?.id === "slot-1";
      const dshUnique = document.querySelectorAll("#beauticode-dsh-sidebar-entry").length;
      const dshMutInit = dshMutations;
      await wait(80);
      const dshSettled = dshMutations === dshMutInit;

      dshEntry.click();
      const openedFromDsh = openedCount;

      // Swap visible rail: slot-0 visible, slot-1 hidden -> moves cleanly to dsh-rail-hidden!
      document.getElementById("dsh-rail-hidden").style.display = "flex";
      document.getElementById("dsh-rail-visible").style.display = "none";
      await wait(60);
      const dshMovedToRail0 = document.getElementById("beauticode-dsh-sidebar-entry")?.parentElement?.id === "dsh-rail-hidden";
      dshMo.disconnect();

      return {
        dwRes, dwInFooter, dwUnique1, dwSettled, openedFromFooter,
        dwInSkills, dwUnique2, dwBackToFooter,
        dshInVisibleRail, dshBeforeSlot1, dshUnique, dshSettled, openedFromDsh, dshMovedToRail0,
      };
    })()`,
  );
  if (!out) return;
  assert.equal(out.dwRes, "ok");
  assert.equal(out.dwInFooter, true, "hidden skills must fall back to visible footer");
  assert.equal(out.dwUnique1, 1);
  assert.equal(out.dwSettled, true, "DoubaoWork observer must not thrash");
  assert.equal(out.openedFromFooter, 1);
  assert.equal(out.dwInSkills, true, "expanding skills must move entry to skills");
  assert.equal(out.dwUnique2, 1);
  assert.equal(out.dwBackToFooter, true, "collapsing skills must return entry to footer");

  assert.equal(out.dshInVisibleRail, true, "DSH must choose visible sidebar.settings slot over hidden first slot");
  assert.equal(out.dshBeforeSlot1, true);
  assert.equal(out.dshUnique, 1);
  assert.equal(out.dshSettled, true, "DSH observer must not thrash");
  assert.equal(out.openedFromDsh, 2);
  assert.equal(out.dshMovedToRail0, true);
});

test("B11: DSH Control Center reads real-time listThemes() + status.themeId including built-ins, switch refresh, and disk fallback", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b11-dsh-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const img = path.join(dir, "dsh-wall.png");
  await fsp.writeFile(img, TINY_PNG);

  const dshRoot = path.join(dir, "dsh-store");
  const store = new BackgroundStore({ root: dshRoot });
  await store.init();
  await store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const t1 = await store.saveCurrentTheme("DSH主题一");
  await store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const t2 = await store.saveCurrentTheme("DSH主题二");

  const { createBeauticodeUi } = await import("../../../integrations/deepseek-harness/ui-host.mjs");
  const ui = createBeauticodeUi({
    dataRoot: dshRoot,
    baseUrl: "http://127.0.0.1:1",
    isSameOrigin: () => true,
    sendJson: (res, code, body) => { res.code = code; res.body = body; },
    readJson: async (req) => JSON.parse(req.rawBody),
  });
  t.after(() => ui.dispose?.());

  async function callCc(body) {
    const res = { code: 0, body: null };
    await ui.controlCenter(
      { method: "POST", headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" }, rawBody: JSON.stringify(body) },
      res,
    );
    return res;
  }

  // Isolate env so default DSH root doesn't leak in
  const prevEnv = process.env.BEAUTICODE_DATA_ROOT;
  process.env.BEAUTICODE_DATA_ROOT = path.join(dir, "unrelated-empty");
  t.after(() => {
    if (prevEnv === undefined) delete process.env.BEAUTICODE_DATA_ROOT;
    else process.env.BEAUTICODE_DATA_ROOT = prevEnv;
  });

  const lib1 = await callCc({ action: "library", payload: { scope: "current" } });
  assert.equal(lib1.code, 200);
  assert.equal(lib1.body.ok, true);
  const names1 = lib1.body.themes.map((x) => x.name);
  assert.ok(names1.includes("DSH主题一"), `expected DSH主题一 in ${JSON.stringify(names1)}`);
  assert.ok(names1.includes("DSH主题二"), `expected DSH主题二 in ${JSON.stringify(names1)}`);
  // Built-in bundled gallery theme should also be present from listThemes()!
  assert.ok(lib1.body.themes.some((x) => x.builtin === true), "must expose built-in bundled theme from actions.listThemes()");
  // t2 was most recently saved & applied -> marked current via status.themeId!
  assert.equal(lib1.body.themes.find((x) => x.id === t2.id)?.current, true);
  assert.equal(lib1.body.themes.find((x) => x.id === t1.id)?.current, false);

  // Switch active theme directly in store -> next library call refreshes current marker!
  await store.useSavedTheme(t1.id);
  const lib2 = await callCc({ action: "library", payload: { scope: "current" } });
  assert.equal(lib2.body.themes.find((x) => x.id === t1.id)?.current, true);
  assert.equal(lib2.body.themes.find((x) => x.id === t2.id)?.current, false);
});

test("B08 / Review-5 rework: DSH controlCenterPreview uses instance dataRoot for DSH, keeps cross-host roots separate, and returns 404 when media is missing", async (t) => {
  const { PassThrough } = await import("node:stream");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b08-dsh-preview-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const img = path.join(dir, "custom-dsh.png");
  await fsp.writeFile(img, TINY_PNG);

  // Custom DSH instance dataRoot (NOT the default env data root).
  const customDshRoot = path.join(dir, "custom-dsh-store");
  const dshStore = new BackgroundStore({ root: customDshRoot });
  await dshStore.init();
  await dshStore.commitImport({ type: "image", imagePath: img, source: "managed" });
  const savedDsh = await dshStore.saveCurrentTheme("自定义根DSH主题");

  // Default env data root points to an unrelated directory containing ONLY a Codex theme (no DSH themes!).
  t.mock.method(os, "homedir", () => dir);
  const defaultLocal = process.platform === "darwin"
    ? path.join(dir, "Library", "Application Support")
    : path.join(dir, "default-local");
  const codexStore = new BackgroundStore({ root: path.join(defaultLocal, "beautiCode", "hosts", "codex") });
  await codexStore.init();
  await codexStore.commitImport({ type: "image", imagePath: img, source: "managed" });
  const savedCodex = await codexStore.saveCurrentTheme("默认根Codex主题");

  const prevDataRoot = process.env.BEAUTICODE_DATA_ROOT;
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.BEAUTICODE_DATA_ROOT = path.join(dir, "empty-default-dsh");
  process.env.LOCALAPPDATA = defaultLocal;
  process.env.XDG_DATA_HOME = defaultLocal;
  t.after(() => {
    if (prevDataRoot === undefined) delete process.env.BEAUTICODE_DATA_ROOT;
    else process.env.BEAUTICODE_DATA_ROOT = prevDataRoot;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
  });

  const { createBeauticodeUi } = await import("../../../integrations/deepseek-harness/ui-host.mjs");
  const ui = createBeauticodeUi({
    dataRoot: customDshRoot,
    baseUrl: "http://127.0.0.1:1",
    isSameOrigin: () => true,
    sendJson: (res, code, body) => { res.code = code; res.body = body; },
    readJson: async (req) => JSON.parse(req.rawBody),
  });
  t.after(() => ui.dispose?.());

  async function requestPreview(host, id) {
    const chunks = [];
    const res = new PassThrough();
    res.statusCode = 0;
    res.headers = {};
    res.headersSent = false;
    res.writeHead = (code, headers = {}) => {
      res.statusCode = code;
      res.headers = headers;
      res.headersSent = true;
      return res;
    };
    res.on("data", (chunk) => chunks.push(chunk));
    await ui.controlCenterPreview(
      {
        method: "GET",
        url: `/__beauticode/ui/cc-preview?host=${encodeURIComponent(host)}&id=${encodeURIComponent(id)}`,
        headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" },
      },
      res,
    );
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
  }

  // 1. DSH theme stored in customDshRoot MUST return HTTP 200 with exact PNG bytes (NOT 404!).
  const dshHit = await requestPreview("dsh", savedDsh.id);
  assert.equal(dshHit.status, 200, "DSH preview must resolve from instance dataRoot even when default root is empty");
  assert.equal(dshHit.headers["content-type"], "image/png");
  assert.deepEqual(dshHit.body, TINY_PNG);

  // 2. Missing/unknown DSH theme MUST cleanly return HTTP 404.
  const dshMiss = await requestPreview("dsh", "nonexistent-theme-id");
  assert.equal(dshMiss.status, 404);

  // 3. Cross-host preview (host=codex) still resolves from Codex's own root, NOT customDshRoot!
  const codexHit = await requestPreview("codex", savedCodex.id);
  assert.equal(codexHit.status, 200, "cross-host preview must resolve from target host's own root");
  assert.deepEqual(codexHit.body, TINY_PNG);
});
