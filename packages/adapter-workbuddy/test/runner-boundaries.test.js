import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as core from "../../core/dist/index.js";
import { withWorkBuddyConnection } from "../../../scripts/wb-connection.mjs";
import { createWorkBuddyGallery } from "../../../scripts/wb-gallery.mjs";

test("WebSocket failure reports a string message or a stable fallback for a plain Event", async t => {
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  for (const [detail, message] of [
    [{ message: "handshake failed" }, "handshake failed"],
    [{}, "connection failed"],
    [{ message: { private: true } }, "connection failed"],
  ]) {
    globalThis.WebSocket = class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("error"), detail)));
      }
    };
    await assert.rejects(withWorkBuddyConnection({
      port: 9335, targets: async () => [{}], pickWorkBuddyTarget: rows => rows[0],
      assertLoopbackDebuggerUrl: () => "fixture", run: () => assert.fail("unexpected session"),
    }), { message: "WS error: " + message });
  }
});

test("gallery retries a busy port only, never an unclassified server error", async t => {
  const attempts = [];
  let errors;
  const mock = t.mock.method(http, "createServer", () => {
    const server = new EventEmitter();
    server.listen = (port, host, ready) => {
      attempts.push([port, host]);
      const error = errors.shift();
      if (error) server.emit("error", error);
      else ready();
    };
    return server;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const start = () => createWorkBuddyGallery({
    core, GALLERY_PORT_BASE: 9337, log: { info() {}, warn() {} }, safeErrorCode: e => e.code,
  }).startGalleryServer(() => {});
  errors = [Object.assign(new Error("busy"), { code: "EADDRINUSE" })];
  assert.equal(await start(), 9338);
  assert.deepEqual(attempts, [[9337, "127.0.0.1"], [9338, "127.0.0.1"]]);
  for (const error of [new Error("unclassified"), Object.assign(new Error("denied"), { code: "EACCES" })]) {
    attempts.length = 0;
    errors = [error];
    assert.equal(await start(), null);
    assert.deepEqual(attempts, [[9337, "127.0.0.1"]]);
  }
});

test("the media allowlist preserves uppercase image and video paths and rejects unknown suffixes", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-media-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls = [];
  const record = kind => async filePath => { calls.push(kind); return { filePath }; };
  const gallery = createWorkBuddyGallery({
    core: { ...core, validateImageFile: record("image"), validateVideoFile: record("video") },
  });
  for (const ext of [".PNG", ".MOV"]) {
    const file = path.join(root, "fixture" + ext);
    await fs.writeFile(file, "fixture");
    assert.equal((await gallery.validateLocalMedia(file)).path, await fs.realpath(file));
  }
  await assert.rejects(gallery.validateLocalMedia(path.join(root, "fixture.png.tmp")), /不支持的媒体格式/);
  assert.deepEqual(calls, ["image", "video"]);
});

test("closing the websocket before open rejects the pending connection", async t => {
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
  };
  const pending = withWorkBuddyConnection({
    port: 9335, targets: async () => [{}], pickWorkBuddyTarget: rows => rows[0],
    assertLoopbackDebuggerUrl: () => "fixture", run: () => assert.fail("unexpected session"),
  });
  await assert.rejects(Promise.race([pending, new Promise(resolve => setImmediate(resolve))]), /closed before open/);
});

test("a page closed during the workspace probe cannot enter the injection callback", async () => {
  let runs = 0;
  const socket = { readyState: WebSocket.OPEN };
  const pending = withWorkBuddyConnection({
    port: 9335, targets: async () => [{}], pickWorkBuddyTarget: rows => rows[0],
    assertLoopbackDebuggerUrl: () => "fixture",
    open: async () => ({ ws: socket, close() {} }),
    probe: async () => { socket.readyState = WebSocket.CLOSED; },
    run: async () => { runs++; },
  });
  await assert.rejects(pending, /disconnected/);
  assert.equal(runs, 0);
});
