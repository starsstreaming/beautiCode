import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createControlCenterBackend, createSerialTaskQueue, reconcilePendingOnlineInstalls } from "../dist/index.js";
import { makeMockFetch, VALID_PNG, VALID_PNG_V2 } from "./fixtures/skin-catalog.js";
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

test("a cancelled WorkBuddy preflight never dispatches a late background change", async () => {
  const source = await fsp.readFile(path.join(repoRoot, "scripts", "wb-cdp-runner.mjs"), "utf8");
  const start = source.indexOf("const galleryReady = startGalleryServer(");
  const end = source.indexOf("// Mount the entry", start);
  assert.ok(start >= 0 && end > start);
  const create = new Function("startGalleryServer", "evaluate", "core", "c",
    source.slice(start, end) + "return galleryReady;");
  const controller = new AbortController();
  const preflight = Promise.withResolvers();
  const calls = [];
  const apply = create(fn => fn, (_conn, expression, timeout) => {
    calls.push({ expression, timeout });
    return calls.length === 1 ? preflight.promise : true;
  }, { markNotCommittedError: error => Object.assign(error, { notCommitted: true }) }, {});
  const task = apply({ file: "wall.png", name: "Wall", signal: controller.signal });
  controller.abort();
  preflight.resolve(true);
  await assert.rejects(task, { notCommitted: true });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].timeout > 0 && calls[0].timeout < 30000);
});

test("B04 v5n realistic callbacks: extracted desktop-cdp-runner (with real default 30s timeout vs ~30.9s late receipt + ack-lost + cancel) and WorkBuddy runner", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-runners-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const { fetchImpl, skins } = makeMockFetch();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = prevFetch; });

  // Part A: Extract real setFileInput + installOnlineSkinDesktop from scripts/desktop-cdp-runner.mjs
  const desktopSrc = await fsp.readFile(path.join(repoRoot, "scripts", "desktop-cdp-runner.mjs"), "utf8");
  const extractSlice = (src, start, end) => {
    const a = src.indexOf(start);
    const b = src.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `slice ${start}..${end} must exist`);
    return src.slice(a, b);
  };
  const desktopCode =
    extractSlice(desktopSrc, "function mediaIdentity(", "function openExternal(") +
    extractSlice(desktopSrc, "function installOnlineSkinDesktop(", "async function buildCatalog(");
  const coreMod = await import("../dist/index.js");
  const makeDesktopInstaller = new Function(
    "fs", "path", "crypto", "core", "args", "spec", "dataRoot", "activeConnection", "skinRegistry", "enqueueGalleryApply", "evaluate",
    desktopCode + "\nreturn installOnlineSkinDesktop;",
  );

  // Exercise both a changed selection and an unchanged pre-existing path.
  const desktopOutcomes = await Promise.all(
    ["normal", "ack-lost", "ack-lost-unflushed", "stale-selection", "slow-receipt-30.9s", "live-cancel-before-commit"].map(async (mode) => {
      const dataRoot = path.join(dir, "desktop-" + mode);
      const themesDir = path.join(dataRoot, "themes");
      await fsp.mkdir(themesDir, { recursive: true });
      const prevFile = path.join(themesDir, "skin-12345678.png");
      const oldBytes = Buffer.from("PREV_DESKTOP_BYTES");
      if (mode === "live-cancel-before-commit" || mode === "ack-lost-unflushed" || mode === "stale-selection") {
        await fsp.writeFile(prevFile, oldBytes);
      }
      const stateFile = path.join(dataRoot, "state.json");
      if (mode === "stale-selection") await fsp.writeFile(stateFile, JSON.stringify({ wallpaper: prevFile }));
      let target = null;
      let cancelledInRenderer = false;
      const start = Date.now();
      const connection = {
        send: async (method, params) => {
          if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
          if (method === "DOM.querySelector") return { nodeId: 2 };
          if (method === "DOM.setFileInputFiles") {
            target = params.files[0];
            if (mode === "stale-selection") throw new Error("CDP lost during file input");
          }
          return {};
        },
      };
      const evaluate = async (_c, expr) => {
        if (expr.includes("__bcDesktopPrepareFile")) return true;
        if (expr.includes("dispatchEvent")) {
          assert.ok(target && fs.existsSync(target));
          if (mode !== "live-cancel-before-commit" && mode !== "ack-lost-unflushed") {
            fs.writeFileSync(stateFile, JSON.stringify({ wallpaper: target, themes: [{ id: "t1", path: target }] }));
          }
          return true;
        }
        if (expr.includes("__bcDesktopApplyResult")) {
          if (mode === "ack-lost" || mode === "ack-lost-unflushed") throw new Error("CDP WebSocket is not open.");
          if (mode === "slow-receipt-30.9s" && Date.now() - start < 30_900) return undefined;
          if (mode === "live-cancel-before-commit") return undefined;
          return { status: "ok" };
        }
        if (expr.includes("__bcDesktopCancelApply")) {
          if (mode === "live-cancel-before-commit") {
            cancelledInRenderer = true;
            return { status: "cancelled-not-committed" };
          }
          if (mode === "ack-lost" || mode === "ack-lost-unflushed") throw new Error("CDP WebSocket is not open.");
          return null;
        }
        throw new Error("unexpected eval: " + expr);
      };
      const install = makeDesktopInstaller(
        fs, path, crypto, coreMod, { host: "cursor" }, { displayName: "Cursor" },
        dataRoot, connection, new Map([["skin-12345678", skins["skin-12345678"]]]),
        createSerialTaskQueue(), evaluate,
      );
      const backend = createControlCenterBackend({
        host: "cursor",
        applyCurrentHostTheme: async () => ({ ok: true }),
        clearBackground: async () => ({ ok: true }),
        onlineInstall: (id, signal) => install(id, { connection, signal }),
      });
      const result = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
      const elapsedMs = Date.now() - start;
      return { mode, result, elapsedMs, target, stateFile, prevFile, oldBytes, cancelledInRenderer };
    }),
  );

  for (const item of desktopOutcomes) {
    assert.notEqual(item.target, item.prevFile);
    if (item.mode === "normal") {
      assert.equal(item.result.ok, true);
      assert.equal(fs.existsSync(item.target), true);
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
    } else if (item.mode === "ack-lost") {
      assert.equal(item.result.ok, false);
      assert.equal(item.result.applied, true, "flushed state.json confirms selection after CDP drop");
      assert.equal(item.result.rolledBack, false);
      assert.equal(fs.existsSync(item.target), true, "ack-lost must preserve selected target on disk");
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
      assert.equal(JSON.parse(fs.readFileSync(item.stateFile, "utf8")).wallpaper, item.target);
    } else if (item.mode === "ack-lost-unflushed" || item.mode === "stale-selection") {
      assert.equal(item.result.ok, false);
      assert.equal(item.result.applied, false);
      assert.equal(item.result.rolledBack, false);
      assert.equal(item.result.pendingVerify, true);
      assert.equal(item.result.recoveryPending, true);
      assert.doesNotMatch(String(item.result.error), /原背景保持不变|已回滚/);
      assert.doesNotMatch(String(item.result.error), /[A-Za-z]:\\/);
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG, "unflushed ack-lost must preserve new file");
      const files = await fsp.readdir(path.dirname(item.target));
      assert.deepEqual(await fsp.readFile(item.prevFile), item.oldBytes);
      await fsp.writeFile(item.prevFile, VALID_PNG_V2); // simulate a downgraded runner
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
      assert.ok(files.includes(".online-install-journal.json"), "journal must be written");
    } else if (item.mode === "slow-receipt-30.9s") {
      assert.ok(item.elapsedMs >= 29_500, `real default 30s timeout expected, got ${item.elapsedMs}ms`);
      assert.equal(item.result.ok, false);
      assert.equal(item.result.rolledBack, false);
      assert.equal(fs.existsSync(item.target), true, "slow-receipt past 30s must NOT delete selected target");
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
      assert.equal(JSON.parse(fs.readFileSync(item.stateFile, "utf8")).wallpaper, item.target);
      assert.doesNotMatch(String(item.result.error), /原背景保持不变|已回滚/);
    } else if (item.mode === "live-cancel-before-commit") {
      assert.equal(item.cancelledInRenderer, true);
      assert.equal(item.result.ok, false);
      assert.equal(item.result.rolledBack, true);
      assert.deepEqual(await fsp.readFile(item.prevFile), item.oldBytes, "confirmed live cancel restores previous bytes");
    }
  }

  // Part B: WorkBuddy realistic runner callback (normal, ack-lost, live-cancel-before-commit, committed-then-disconnect)
  const wbSrc = await fsp.readFile(path.join(repoRoot, "scripts", "wb-cdp-runner.mjs"), "utf8");
  const wbCode = extractSlice(wbSrc, "function installOnlineSkinWorkBuddy(", "function mediaIdentity(");
  const makeWbInstaller = new Function(
    "fs", "path", "core", "DATA_DIR", "STATE_FILE", "galleryConn", "galleryApplyFn",
    "skinRegistry", "enqueueGalleryApply", "evaluate", "readPersistState", "log",
    "let pendingNameDiagnostic = null;\n" + wbCode + "\nreturn installOnlineSkinWorkBuddy;",
  );
  // A caller may omit cancellation. A supplied signal must survive the queue unchanged.
  const signals = [];
  const install = makeWbInstaller(fs, path, {
    async installApprovedSkinToStateHost({ signal, skinId }) {
      signals.push(signal);
      signal?.throwIfAborted();
      return { skin: { id: skinId }, message: "ok" };
    },
  }, dir, null, {}, async () => {}, new Map(), createSerialTaskQueue());
  const cancel = new AbortController();
  await install("skin-12345678");
  cancel.abort();
  await assert.rejects(install("skin-12345678", { signal: cancel.signal }), { name: "AbortError" });
  assert.equal(signals[0], undefined);
  assert.equal(signals[1], cancel.signal);

  for (const mode of ["normal", "ack-lost", "stale-selection", "live-cancel"]) {
    const wbDataDir = path.join(dir, "wb-" + mode);
    const wbThemesDir = path.join(wbDataDir, "themes");
    await fsp.mkdir(wbThemesDir, { recursive: true });
    const wbPrev = path.join(wbThemesDir, "skin-12345678.png");
    const wbOldBytes = Buffer.from("WB_OLD_BYTES");
    await fsp.writeFile(wbPrev, wbOldBytes);
    const wbStateFile = path.join(wbDataDir, "state.json");
    if (mode === "stale-selection") await fsp.writeFile(wbStateFile, JSON.stringify({ wallpaper: wbPrev }));
    let selectedPath = null;
    const conn = {};
    const applyFn = async ({ file }) => {
      if (mode === "stale-selection") throw new Error("no receipt");
      if (mode === "normal") {
        selectedPath = file;
        fs.writeFileSync(wbStateFile, JSON.stringify({ wallpaper: file, activeThemeId: "t1", themes: [{ id: "t1", name: "樱花物语", path: file }] }));
        return;
      }
      if (mode === "ack-lost") {
        selectedPath = file;
        fs.writeFileSync(wbStateFile, JSON.stringify({ wallpaper: file, activeThemeId: "t1", themes: [{ id: "t1", name: "樱花物语", path: file }] }));
        throw new Error("CDP WebSocket closed after WorkBuddy selection");
      }
      if (mode === "live-cancel") {
        throw new Error("WorkBuddy apply interrupted before commit");
      }
    };
    let diagnosticTimeout;
    const evaluate = async (_c, expr, timeout) => {
      if (expr.includes("__bcCancelBackgroundApply")) {
        if (mode === "live-cancel") return { status: "cancelled-not-committed" };
        throw new Error("CDP closed");
      }
      if (expr.includes("__bcPersistGet")) {
        diagnosticTimeout = timeout;
        throw new Error("diagnostic timeout");
      }
      return null;
    };
    const readPersistState = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
    const wbInstall = makeWbInstaller(
      fs, path, coreMod, wbDataDir, wbStateFile, conn, applyFn,
      new Map([["skin-12345678", skins["skin-12345678"]]]), createSerialTaskQueue(),
      evaluate, readPersistState, { info() {}, warn() {} },
    );
    const backend = createControlCenterBackend({
      host: "workbuddy",
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: (id, signal) => wbInstall(id, { connection: conn, applyFn, signal }),
    });
    const res = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    if (mode === "normal") {
      assert.equal(res.ok, true);
      assert.equal(diagnosticTimeout, 2500);
      assert.notEqual(selectedPath, wbPrev);
      assert.deepEqual(await fsp.readFile(selectedPath), VALID_PNG);
    } else if (mode === "ack-lost") {
      assert.equal(res.ok, false);
      assert.equal(res.applied, true, "disk state.json confirms WorkBuddy selected the file");
      assert.equal(res.rolledBack, false);
      assert.deepEqual(await fsp.readFile(selectedPath), VALID_PNG);
      assert.doesNotMatch(String(res.error), /原背景保持不变|已回滚/);
    } else if (mode === "stale-selection") {
      assert.equal(res.pendingVerify, true);
      assert.equal(res.rolledBack, false);
      const rec = await reconcilePendingOnlineInstalls({ dataDir: wbDataDir, activeWallpaper: wbPrev, stateReadable: true });
      assert.equal(rec.preserved, 1);
      assert.deepEqual(await fsp.readFile(wbPrev), wbOldBytes);
      const version = (await fsp.readdir(wbThemesDir)).find(file => file.includes(".install-"));
      await fsp.writeFile(wbPrev, VALID_PNG_V2);
      assert.deepEqual(await fsp.readFile(path.join(wbThemesDir, version)), VALID_PNG);
    } else if (mode === "live-cancel") {
      assert.equal(res.ok, false);
      assert.equal(res.rolledBack, true);
      assert.deepEqual(await fsp.readFile(wbPrev), wbOldBytes, "WorkBuddy live-cancel restores old bytes");
    }
  }
});
