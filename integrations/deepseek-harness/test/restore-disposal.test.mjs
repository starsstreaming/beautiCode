import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { loadAdapter, stopInProcessSession } from "../host-apply.mjs";
import { createPluginServer, openEvents } from "./plugin-server.mjs";

for (const phase of ["probe", "start"]) {
  test("disposing the bridge drains a pending restore at " + phase, { timeout: 10000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-restore-drain-"));
    const { DshSession } = await loadAdapter();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const events = [];
    const pause = async () => { entered.resolve(); await release.promise; };
    t.mock.method(globalThis, "fetch", async () => {
      if (phase === "probe") await pause();
      return new Response("{}", { status: 200 });
    });
    t.mock.method(DshSession.prototype, "start", async function () {
      if (phase === "start") await pause();
      Object.defineProperty(this, "isOpen", { value: true });
      await fs.writeFile(path.join(root, "lease"), "active");
      events.push("started");
    });
    t.mock.method(DshSession.prototype, "reapply", async () => { events.push("reapplied"); });
    t.mock.method(DshSession.prototype, "stop", async () => {
      await fs.unlink(path.join(root, "lease"));
      events.push("stopped");
    });
    const plugin = await createPluginServer(path.join(root, "token"));
    const client = await openEvents(plugin.origin, "restore-dispose-001");
    let closing;
    t.after(async () => {
      release.resolve();
      client.request.destroy();
      client.response.destroy();
      await (closing ?? plugin.dispose());
      await stopInProcessSession(root);
      await fs.rm(root, { recursive: true, force: true });
    });
    await entered.promise;
    closing = plugin.dispose().then(() => events.push("disposed"));
    await tick();
    await tick();
    const endedEarly = events.includes("disposed");
    release.resolve();
    await closing;
    assert.equal(endedEarly, false);
    assert.equal(events.at(-1), "disposed");
    assert.equal(events.includes("reapplied"), false);
    if (phase === "start") assert.deepEqual(events, ["started", "stopped", "disposed"]);
    else assert.deepEqual(events, ["disposed"]);
    assert.deepEqual(await fs.readdir(root), []);
  });
}
