import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import {
  PRESENTATION_EXPRESSION,
  classifyCodexPresentation,
  classifyEntry,
  isCodexRuntimeReady,
  probeCodexHealth,
} from "../../../integrations/codex-desktop/health.mjs";
import { selectCodexPrimaryTargets } from "../dist/index.js";

const ready = () => ({ runtimeReady: true, taskOwned: true });
const guardian = () => "running";

test("independent watcher installation recognizes owned Run startup wiring", async () => {
  const result = await probeCodexHealth({
    installation: () => ({ runtimeReady: true, taskOwned: false, runKeyOwned: true }),
    guardian, host: () => [],
  });
  assert.equal(result.installation, "ready");
  assert.equal(result.taskOwned, false);
  assert.equal(result.runKeyOwned, true);
  assert.equal(result.action, "wait-for-launch");
  const unowned = await probeCodexHealth({
    installation: () => ({ runtimeReady: true, taskOwned: false, runKeyOwned: false }),
    guardian, host: () => [],
  });
  assert.equal(unowned.installation, "incomplete");
});

test("closed Codex is normal idle and never triggers a launch", async () => {
  const result = await probeCodexHealth({ installation: ready, guardian, host: () => [], cdp: () => { throw Error("not called"); }, entry: () => { throw Error("not called"); } });
  assert.equal(result.host, "closed");
  assert.equal(result.action, "wait-for-launch");
});

test("old blind Codex is reported without an automatic restart", async () => {
  const result = await probeCodexHealth({
    installation: ready, guardian,
    host: () => [{ pid: 42, createdAtMs: Date.now() - 30_000, port: null }],
    cdp: () => ({ state: "missing" }), entry: () => "not-checked",
  });
  assert.equal(result.cdp, "missing");
  assert.equal(result.action, "manual-restart-available");
});

test("wrong host and offscreen entry are not reported as visible", async () => {
  const base = { installation: ready, guardian, host: () => [{ pid: 42, port: 9335 }] };
  assert.equal((await probeCodexHealth({ ...base, cdp: () => ({ state: "wrong-host" }), entry: () => "visible" })).entry, "not-checked");
  assert.equal((await probeCodexHealth({ ...base, cdp: () => ({ state: "connected", primaryPages: 2 }), entry: () => "offscreen" })).entry, "offscreen");
  assert.equal(classifyEntry({ exists: true, inViewport: true, hitTest: false }), "offscreen");
  assert.equal(classifyEntry({ exists: true, inViewport: false, hitTest: false, scrolledInVisibleSidebar: false }), "offscreen");
  assert.equal(classifyEntry({ exists: true, inViewport: false, hitTest: false, scrolledInVisibleSidebar: true }), "visible");
  assert.equal(classifyEntry({ exists: false }), "not-mounted");
});

test("stage-specific timeout preserves independent observations without leaking errors", async t => {
  // Keep the scheduling of the three probes independent of runner load.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const pending = probeCodexHealth({ installation: () => new Promise(() => {}), guardian, host: () => [] }, 20);
  await new Promise(setImmediate);
  t.mock.timers.tick(20);
  const result = await pending;
  assert.equal(result.installation, "incomplete");
  assert.equal(result.reason, "probe-timeout:installation");
  assert.equal(result.host, "closed");
  assert.equal(result.action, "inspect-guardian");
  assert.doesNotMatch(JSON.stringify(result), /Users|private|http/);
});

test("independent slow Windows probes run concurrently within one health deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const delay = () => new Promise((resolve) => setTimeout(resolve, 70));
  const pending = probeCodexHealth({
    installation: async () => { await delay(); return ready(); },
    guardian: async () => { await delay(); return "running"; },
    host: async () => { await delay(); return []; },
  }, 180);
  await new Promise(setImmediate);
  t.mock.timers.tick(70);
  const result = await pending;
  assert.equal(result.installation, "ready");
  assert.equal(result.guardian, "running");
  assert.equal(result.host, "closed");
  assert.equal(result.reason, undefined);
});

test("health chooses the same highest-ranked Codex shell as the injector", () => {
  const targets = [
    { id: "z", url: "app://-/", title: "Codex" },
    { id: "a", url: "app://-/index.html", title: "Codex" },
    { id: "0", url: "app://-/index.html?initialRoute=%2Favatar-overlay", title: "Codex" },
  ];
  assert.deepEqual(selectCodexPrimaryTargets(targets).map((target) => target.id), ["a"]);
});

test("runtime health requires a valid pointer, launcher and active entrypoint", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-health-"));
  try {
    const helper = path.join(root, "codex-plugin");
    const runtime = helper;
    await fs.mkdir(helper, { recursive: true });
    await fs.writeFile(path.join(helper, "codex-watchdog.mjs"), "");
    assert.equal(isCodexRuntimeReady(root), false);
    await fs.mkdir(path.join(runtime, "versions", "v1"), { recursive: true });
    await fs.writeFile(path.join(runtime, process.platform === "linux" ? "launcher.sh" : "launcher.ps1"), "");
    await fs.writeFile(path.join(runtime, "current.json"), JSON.stringify({ schema: "beauticode.runtime/v1", host: "codex-plugin", version: "v1", entrypoint: "codex-watchdog.mjs" }));
    assert.equal(isCodexRuntimeReady(root), false);
    await fs.writeFile(path.join(runtime, "versions", "v1", "codex-watchdog.mjs"), "");
    assert.equal(isCodexRuntimeReady(root), true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("Codex health propagates presentation evidence alongside visible entry", async () => {
  const presentation = classifyCodexPresentation({
    entryProbe: { exists: true, inViewport: true, hitTest: true },
    anchor: true, style: true, stage: true, selected: true,
    media: true, mediaVisible: true, occluded: false, opaqueSelectors: [], unverifiable: false,
  });
  const result = await probeCodexHealth({
    installation: ready,
    guardian,
    host: () => [{ pid: 42, port: 9335 }],
    cdp: () => ({ state: "connected", primaryPages: 1 }),
    entry: () => presentation,
  });
  assert.equal(result.entry, "visible");
  assert.equal(result.anchor, true);
  assert.equal(result.stage, true);
  assert.equal(result.mediaVisible, true);
  assert.equal(result.occluded, false);
});

function findHeadlessBrowser() {
  if (process.env.BEAUTICODE_TEST_BROWSER) return process.env.BEAUTICODE_TEST_BROWSER;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge"];
  return candidates.find((file) => fsSync.existsSync(file)) ?? null;
}

const HEADLESS_BROWSER = findHeadlessBrowser();

test("A05: real layout engine verifies scrolled sidebar offsets, overflow modes, occlusion, collapse, horizontal shift and non-mutating scroll", { skip: !HEADLESS_BROWSER }, async (t) => {
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
  });
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a05-edge-"));
  const child = spawn(HEADLESS_BROWSER, [
    "--headless=new",
    "--disable-gpu",
    ...(process.platform === "linux"
      ? [
          "--no-sandbox",
          "--disable-setuid-sandbox",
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
    "--window-size=1200,800",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < 4096) stderr += chunk;
  });

  let ws = null;
  t.after(async () => {
    try { ws?.close(); } catch {}
    try { child.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 200));
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  });

  let wsUrl = null;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const target = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (target) { wsUrl = target.webSocketDebuggerUrl; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(wsUrl, `headless browser CDP page target must be reachable (exit=${child.exitCode}, stderr=${stderr.trim().slice(0, 300)})`);

  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let reqSeq = 0;
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++reqSeq;
    const onMessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== id) return;
      ws.removeEventListener("message", onMessage);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp("Page.enable");
  const { frameTree } = await cdp("Page.getFrameTree");
  const frameId = frameTree.frame.id;

  const probeHtml = async (html, setupJs = "") => {
    await cdp("Page.setDocumentContent", { frameId, html });
    if (setupJs) {
      await cdp("Runtime.evaluate", { expression: setupJs, returnByValue: true });
    }
    const evaluated = await cdp("Runtime.evaluate", {
      expression: `(() => {
        const scroller = document.querySelector('[data-scroller]') || document.querySelector('aside.app-shell-left-panel');
        const beforeTop = scroller ? scroller.scrollTop : null;
        const beforeLeft = scroller ? scroller.scrollLeft : null;
        const res = ${PRESENTATION_EXPRESSION};
        const afterTop = scroller ? scroller.scrollTop : null;
        const afterLeft = scroller ? scroller.scrollLeft : null;
        return { res, beforeTop, afterTop, beforeLeft, afterLeft };
      })()`,
      returnByValue: true,
    });
    assert.equal(evaluated.exceptionDetails, undefined, JSON.stringify(evaluated.exceptionDetails));
    const { res, beforeTop, afterTop, beforeLeft, afterLeft } = evaluated.result.value;
    assert.equal(afterTop, beforeTop, "probe must never mutate scrollTop");
    assert.equal(afterLeft, beforeLeft, "probe must never mutate scrollLeft");
    return classifyCodexPresentation(res);
  };

  // 1. 150px overflow-y:auto sidebar with button at 300px AND 900px: BOTH visible!
  const auto300 = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:150px;overflow-y:auto;position:relative"><div data-sidebar-destination="skills" style="height:28px">Skills</div><div style="height:272px"></div><div id="beauticode-console" style="height:32px">背景</div><div style="height:600px"></div></aside></body></html>`,
    `document.querySelector('aside').scrollTop = 24;`,
  );
  assert.equal(auto300.entry, "visible");
  assert.equal(auto300.anchor, true);

  const auto900 = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:150px;overflow-y:auto;position:relative"><div style="height:900px"></div><div id="beauticode-console" style="height:32px">背景</div><div style="height:200px"></div></aside></body></html>`,
  );
  assert.equal(auto900.entry, "visible");

  // 2. overflow-y:scroll is reachable -> visible.
  const scroll300 = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:150px;overflow-y:scroll;position:relative"><div style="height:300px"></div><div id="beauticode-console" style="height:32px">背景</div><div style="height:200px"></div></aside></body></html>`,
  );
  assert.equal(scroll300.entry, "visible");

  // 3. overflow-y:clip and overflow-y:hidden cannot be scrolled -> offscreen!
  for (const mode of ["clip", "hidden"]) {
    const res = await probeHtml(
      `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:150px;overflow-y:${mode};position:relative"><div style="height:900px"></div><div id="beauticode-console" style="height:32px">背景</div><div style="height:200px"></div></aside></body></html>`,
    );
    assert.equal(res.entry, "offscreen", `overflow-y:${mode} must be offscreen`);
  }

  // 4. Occlusion by external modal/overlay (both direct visible button and scrolled sidebar) -> offscreen!
  const occludedDirect = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:200px;overflow-y:auto"><div id="beauticode-console" style="height:32px">背景</div></aside><div style="position:fixed;inset:0;background:rgba(0,0,0,0.8);z-index:999">modal</div></body></html>`,
  );
  assert.equal(occludedDirect.entry, "offscreen");

  const occludedScrolled = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:150px;overflow-y:auto"><div style="height:300px"></div><div id="beauticode-console" style="height:32px">背景</div></aside><div style="position:fixed;inset:0;background:rgba(0,0,0,0.8);z-index:999">modal</div></body></html>`,
  );
  assert.equal(occludedScrolled.entry, "offscreen");

  // 5. beautiCode's own overlay (data-bc-ui="true") is ignored during hitTest -> visible!
  const ownOverlay = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:200px;overflow-y:auto"><div id="beauticode-console" style="height:32px">背景</div></aside><div data-bc-ui="true" style="position:fixed;inset:0;z-index:999">popup</div></body></html>`,
  );
  assert.equal(ownOverlay.entry, "visible");

  // 6. Collapsed sidebar (display:none and width:0 overflow:hidden) -> offscreen!
  const collapsedNone = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="display:none;width:220px;height:150px;overflow-y:auto"><div id="beauticode-console" style="height:32px">背景</div></aside></body></html>`,
  );
  assert.equal(collapsedNone.entry, "offscreen");

  const collapsedWidth = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:0;height:150px;overflow:hidden"><div style="width:220px;height:150px;overflow-y:auto"><div style="height:300px"></div><div id="beauticode-console" style="height:32px">背景</div></div></aside></body></html>`,
  );
  assert.equal(collapsedWidth.entry, "offscreen");

  // 7. Horizontally shifted out of sidebar -> offscreen!
  const shiftedLeft = await probeHtml(
    `<!doctype html><html><body style="margin:0"><aside class="app-shell-left-panel" style="width:220px;height:150px;overflow-y:auto;overflow-x:hidden;position:relative"><div style="height:300px"></div><div id="beauticode-console" style="height:32px;width:180px;transform:translateX(-400px)">背景</div></aside></body></html>`,
  );
  assert.equal(shiftedLeft.entry, "offscreen");

  // 8. Legacy Explore anchor layout remains compatible.
  const legacyExplore = await probeHtml(
    `<!doctype html><html><body style="margin:0"><nav style="width:180px;height:200px"><button style="width:100px;height:32px">探索</button><div id="beauticode-console" style="height:32px">背景</div></nav></body></html>`,
  );
  assert.equal(legacyExplore.entry, "visible");
  assert.equal(legacyExplore.anchor, true);
  // Inject the real console source in a real layout engine (not a native client).
  const consoleSource = await fs.readFile(new URL("../src/renderer/console.js", import.meta.url), "utf8");
  for (const inactive of ['style="position:absolute;left:-1000px"', 'aria-hidden="true" style="opacity:0"']) {
    await cdp("Page.setDocumentContent", { frameId, html: `<body><div ${inactive}><aside class="app-shell-left-panel" style="width:200px"><button data-sidebar-destination="builtin:sites">Sites</button></aside></div><aside id="active" class="app-shell-left-panel" style="width:200px"><button data-sidebar-destination="builtin:skills">Skills</button></aside></body>` });
    const mount = await cdp("Runtime.evaluate", { expression: `window.__beauticodeConsoleDispose?.(); delete window.__beauticodeConsoleLoaded; ${consoleSource}; document.getElementById('beauticode-console')?.closest('aside')?.id`, returnByValue: true });
    assert.equal(mount.result?.value, "active", inactive);
  }

});

test("video diagnosis never certifies previous-generation media or image poster as current video", () => {
  const rect = () => ({ width: 500, height: 300, left: 0, top: 0, right: 500, bottom: 300 });
  const img = { tagName: "IMG", complete: true, naturalWidth: 500, getBoundingClientRect: rect };
  const video = { tagName: "VIDEO", readyState: 4, videoWidth: 500, getBoundingClientRect: rect };
  for (const [snapshot, videos, expected] of [
    [{ active: true, media: "video", videoReady: false }, [], false], // only poster exists
    [{ active: true, media: "video", videoReady: false }, [video], false], // previous frame held during switch
    [{ active: true, media: "video-pending", videoReady: false }, [video], false],
    [{ active: true, media: "video", videoReady: true }, [video], true],
  ]) {
    const stage = { querySelectorAll: () => videos, querySelector: () => img };
    const document = { querySelectorAll: () => [], getElementById: id => id === "beauticode-bg-stage" ? stage : null };
    const result = vm.runInNewContext(PRESENTATION_EXPRESSION, {
      document, innerWidth: 1280, innerHeight: 800, window: { __BEAUTICODE_BG__: { snapshot: () => snapshot } },
      getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }),
    });
    assert.equal(result.media, expected);
  }
});
