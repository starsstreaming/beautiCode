import assert from "node:assert/strict";
import test from "node:test";
import { inspectWorkBuddyUiHealth, WORKBUDDY_CDP_ENV_KEY } from "../dist/index.js";

const targetUrl = "file:///C:/WorkBuddy/resources/app.asar/renderer/index.html";

async function probeHealth(overrides = {}, windows = 1) {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const previousPort = process.env[WORKBUDDY_CDP_ENV_KEY];
  const port = 19335;
  const evidence = {
    anchor: true, entry: true, style: true, stage: true,
    selected: true, unverifiable: false, media: true, mediaVisible: true,
    occluded: false, opaqueSelectors: [], ...overrides,
  };
  let expression = "";
  globalThis.fetch = async input => {
    const url = new URL(input);
    assert.equal(url.port, String(port));
    if (url.pathname === "/json/version") return Response.json({ Browser: "WorkBuddy fixture" });
    assert.equal(url.pathname, "/json/list");
    return Response.json(Array.from({ length: windows }, (_, id) => ({
      id: String(id), type: "page", url: targetUrl,
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`,
    })));
  };
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(raw) {
      const request = JSON.parse(raw);
      assert.equal(request.method, "Runtime.evaluate");
      expression = request.params.expression;
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ id: request.id, result: { result: { value: evidence } } }),
      })));
    }
    close() {}
  };
  process.env[WORKBUDDY_CDP_ENV_KEY] = String(port);
  try {
    const health = await inspectWorkBuddyUiHealth(port);
    assert.equal(health.cdp, "connected");
    if (windows > 1) {
      assert.equal(expression, "");
      return health;
    }
    assert.match(expression, /\.layout-window-frame__body/);
    assert.deepEqual(health.opaqueSelectors, evidence.opaqueSelectors);
    return health;
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    if (previousPort === undefined) delete process.env[WORKBUDDY_CDP_ENV_KEY];
    else process.env[WORKBUDDY_CDP_ENV_KEY] = previousPort;
  }
}

test("WorkBuddy health reports a visible injected background without claiming visual proof", async () => {
  const health = await probeHealth();
  assert.equal(health.state, "presentation-unverified");
  assert.equal(health.occluded, false);
});

test("WorkBuddy health retains the opaque 5.11.3 carrier and never reports ready", async () => {
  const opaqueSelectors = [".layout-window-frame__body"];
  const health = await probeHealth({ occluded: true, opaqueSelectors });
  assert.equal(health.state, "injected-but-occluded");
  assert.equal(health.mediaVisible, true);
  assert.deepEqual(health.opaqueSelectors, opaqueSelectors);
});

test("WorkBuddy health distinguishes cleared and hidden media", async () => {
  const cleared = await probeHealth({ selected: false, media: false, mediaVisible: false });
  assert.equal(cleared.state, "no-background");
  const hidden = await probeHealth({ mediaVisible: false });
  assert.equal(hidden.state, "injected-but-occluded");
});

test("multiple WorkBuddy windows do not inherit the first page's health", async () => {
  assert.equal((await probeHealth({}, 2)).state, "host-ambiguous");
  assert.equal((await probeHealth({ media: false })).state, "media-not-ready");
});
