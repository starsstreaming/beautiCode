import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DshSession } from "../dist/index.js";

test("stopping during store initialization cannot acquire a late injector lease", async t => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-stop-"));
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true }));
  const session = new DshSession({ dataRoot, bundledGallery: false, honorTrayHandoff: false });
  const gate = Promise.withResolvers();
  session.store.init = () => gate.promise;
  const start = session.start();
  const stop = session.stop();
  gate.resolve();
  const [started, stopped] = await Promise.allSettled([start, stop]);
  try {
    assert.equal(stopped.status, "fulfilled");
    assert.equal(started.status, "rejected");
    assert.equal(session.watchTimer, null);
    assert.equal(session.releaseLock, null);
    await assert.rejects(fs.stat(path.join(dataRoot, "injector.lock")), { code: "ENOENT" });
  } finally {
    clearInterval(session.watchTimer);
    await session.releaseLock?.();
  }
});

test("a pending display read cannot turn fish mode back on after shutdown", async () => {
  const session = new DshSession({ dataRoot: os.tmpdir(), bundledGallery: false });
  const gate = Promise.withResolvers();
  const events = [];
  session.releaseLock = async () => { events.push("unlock"); };
  session.store.readActiveManifest = () => gate.promise;
  session.host = { async setFishMode(fish) { events.push(fish); return { ok: true, fish, sessions: 1 }; } };
  const operation = session.setFishMode(true);
  const stop = session.stop();
  await new Promise(setImmediate);
  gate.resolve({ background: { type: "image" } });
  const result = await operation;
  await stop;
  assert.equal(result.ok, false);
  assert.deepEqual(events, ["unlock"]);
});

for (const action of ["setMuted", "setBackgroundTone"]) {
  test("stop drains pending " + action + " before releasing the lease", async () => {
    const session = new DshSession({ dataRoot: os.tmpdir(), bundledGallery: false });
    const gate = Promise.withResolvers();
    const events = [];
    session.releaseLock = async () => { events.push("unlock"); };
    session.host = { async [action]() { await gate.promise; events.push("result"); return { ok: false }; } };
    const pending = session[action](action === "setMuted" ? true : "dark");
    const stop = session.stop();
    await new Promise(setImmediate);
    gate.resolve();
    await Promise.all([pending, stop]);
    assert.deepEqual(events, ["result", "unlock"]);
  });
}
