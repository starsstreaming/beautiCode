import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createControlCenterBackend } from "../../core/dist/index.js";
import { makeMockFetch } from "../../core/test/fixtures/skin-catalog.js";

test("B04: DSH gallery.installSkin and Codex online-install succeed with offline mock catalog and clean up on failure/cancel", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-dsh-codex-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const { createGalleryHandlers } = await import("../../../integrations/deepseek-harness/gallery-host.mjs");
  const { fetchImpl } = makeMockFetch();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = prevFetch; });

  const imported = [];
  const dshRoot = path.join(dir, "dsh");
  const gallery = createGalleryHandlers({
    dataRoot: dshRoot,
    actions: {
      importTheme: async (input) => {
        imported.push(input);
        return { ok: true, theme: { id: "dsh-installed", name: input.name }, message: `已安装「${input.name}」` };
      },
    },
  });

  // DSH image & video install via Control Center backend
  const dshBackend = createControlCenterBackend({
    host: "dsh",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    onlineInstall: (skinId, signal) => gallery.installSkin(skinId, { signal }),
  });

  const dshImg = await dshBackend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
  assert.equal(dshImg.ok, true);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].provenance.sourceSkinId, "skin-12345678");

  const dshVid = await dshBackend.handle({ action: "online-install", payload: { id: "skin-87654321" } });
  assert.equal(dshVid.ok, true);
  assert.equal(imported.length, 2);
  assert.ok(imported[1].videoPath);

  // DSH abort preserves previous state and cleans temp dir
  const ac = new AbortController();
  ac.abort();
  const dshCancelled = await gallery.installSkin("skin-12345678", { signal: ac.signal });
  assert.equal(dshCancelled.ok, false);
  const dshTmp = await fsp.readdir(path.join(dshRoot, "tmp", "gallery")).catch(() => []);
  assert.deepEqual(dshTmp, []);

  // Codex console-host online-install
  const { createConsoleHost } = await import("../../adapter-codex/dist/console-host.js");
  const codexRoot = path.join(dir, "codex");
  const codexImported = [];
  const mkdir = fsp.mkdir;
  let invitationWrites = 0;
  t.mock.method(fsp, "mkdir", async (target, ...args) => {
    if (path.basename(String(target)) === "star-invitation") {
      invitationWrites++;
      throw new Error("An offline fixture must not claim a real invitation");
    }
    return mkdir(target, ...args);
  });
  const consoleHost = createConsoleHost({
    dataRoot: codexRoot,
    status: async () => ({ manifest: { background: null }, muted: true, themeId: null }),
    listSavedThemes: async () => [],
    applyAndSaveTheme: async (input, name) => {
      codexImported.push({ input, name });
      return { ok: true, theme: { id: "cx-1", name } };
    },
    useSavedTheme: async () => ({ ok: true }),
    apply: async () => ({ ok: true }),
    deleteSavedTheme: async () => true,
  });
  const codexRes = await consoleHost.handleControlCenter({
    action: "online-install",
    payload: { id: "skin-12345678" },
  });
  assert.equal(codexRes.ok, true);
  assert.equal(invitationWrites, 0);
  assert.equal(codexImported.length, 1);
  assert.equal(codexImported[0].input.provenance.sourceSkinId, "skin-12345678");
  // Model an abort precisely at the transition from streaming to applying.
  const original = AbortSignal.prototype.throwIfAborted;
  let guarded = false;
  t.mock.method(AbortSignal.prototype, "throwIfAborted", function () {
    if (new Error().stack.includes("beginApply")) {
      guarded = true;
      throw new DOMException("Aborted", "AbortError");
    }
    return original.call(this);
  });
  const cancelled = await consoleHost.handleControlCenter({ action: "online-install", payload: { id: "skin-12345678" } });
  assert.equal(guarded, true);
  assert.equal(cancelled.ok, false);
  assert.equal(codexImported.length, 1);
});

test("DSH control center cancels an outstanding install download on disconnect or disposal", async t => {
  const { createBeauticodeUi } = await import("../../../integrations/deepseek-harness/ui-host.mjs");
  const { EventEmitter } = await import("node:events");
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-ui-install-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const ui = createBeauticodeUi({
    dataRoot, baseUrl: "http://127.0.0.1:1", isSameOrigin: () => true,
    readJson: async () => ({ action: "online-install", payload: { id: "skin-12345678" } }),
    sendJson: res => { res.sent = true; },
  });
  t.after(() => ui.dispose());
  let started, release;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    started.resolve(init.signal);
    await release.promise;
    throw new Error("offline fixture");
  });
  for (const event of ["close", "dispose"]) {
    started = Promise.withResolvers();
    release = Promise.withResolvers();
    const res = new EventEmitter();
    const task = ui.controlCenter({ method: "POST" }, res);
    const signal = await Promise.race([started.promise, task.then(() => null)]);
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    if (event === "close") { res.destroyed = true; res.emit("close"); }
    else await ui.dispose();
    const aborted = signal.aborted;
    release.resolve();
    await task;
    assert.equal(aborted, true);
    assert.equal(res.sent, undefined);
    assert.equal(res.listenerCount("close"), 0);
  }
});

test("DSH control center releases the active picker on response close and on disposal", async t => {
  const { createBeauticodeUi } = await import("../../../integrations/deepseek-harness/ui-host.mjs");
  const { EventEmitter } = await import("node:events");
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-ui-picker-"));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  let started;
  const ui = createBeauticodeUi({
    dataRoot, baseUrl: "http://127.0.0.1:1", isSameOrigin: () => true,
    readJson: async () => ({ action: "pick", payload: { kind: "image" } }),
    sendJson: res => { res.sent = true; },
    pickMedia: async (_kind, { signal } = {}) => {
      started.resolve(signal);
      if (signal) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { path: "late.png" };
    },
  });
  t.after(() => ui.dispose());
  for (const event of ["close", "dispose"]) {
    started = Promise.withResolvers();
    const res = new EventEmitter();
    res.destroy = () => { res.destroyed = true; res.emit("close"); };
    const task = ui.controlCenter({ method: "POST" }, res);
    const signal = await started.promise;
    assert.ok(signal);
    if (event === "close") res.destroy();
    else ui.dispose();
    await task;
    assert.equal(signal.aborted, true);
    assert.equal(res.sent, undefined);
    assert.equal(res.listenerCount("close"), 0);
  }
});
