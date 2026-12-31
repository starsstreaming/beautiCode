import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import * as guardian from "../../../integrations/codex-desktop/codex-watchdog.mjs";
const { logGuardianEvent, startCodexHelperWatchdog } = guardian;

test("guardian diagnostics are bounded and tolerate an unavailable log", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-log-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, "logs", "codex-guardian.log");
  logGuardianEvent(home, "lease acquired");
  assert.match(await fs.readFile(file, "utf8"), /guardian=\d+ lease acquired/);
  await fs.appendFile(file, "x".repeat(128 * 1024));
  logGuardianEvent(home, "exit code=0");
  assert.ok((await fs.stat(file)).size < 1024);
  await fs.unlink(file);
  await fs.mkdir(file);
  assert.doesNotThrow(() => logGuardianEvent(home, "lease acquired"));
  assert.ok((await fs.stat(file)).isDirectory());
});

test("guardian restarts after a synchronous spawn error and a throwing log sink", async () => {
  let attempts = 0;
  const child = new EventEmitter();
  child.pid = 123;
  child.kill = () => {};
  const ready = Promise.withResolvers();
  const guard = startCodexHelperWatchdog({
    restartDelayMs: 5,
    spawnImpl() {
      if (++attempts === 1) throw Object.assign(new Error("transient failure"), { code: "EAGAIN" });
      ready.resolve();
      return child;
    },
    log() { throw new Error("closed log"); },
  });
  try {
    await Promise.race([ready.promise, delay(1500, null, { ref: false })]);
    assert.equal(guard.childPid, 123);
    guard.stop();
    await delay(25);
    assert.equal(attempts, 2);
  } finally { guard.stop(); }
});

test("broken logging cannot stop recovery or duplicate the replacement", async () => {
  const children = [];
  const guard = startCodexHelperWatchdog({
    restartDelayMs: 5,
    spawnImpl(_node, _args, options) {
      const child = new EventEmitter();
      child.pid = 200 + children.length;
      child.kill = () => {};
      child.stdioMode = options.stdio;
      children.push(child);
      return child;
    },
    log() { throw new Error("closed pipe"); },
  });
  try {
    children[0].emit("error", new Error("spawn failed"));
    children[0].emit("exit", 1, null);
    await delay(40);
    assert.equal(children.length, 2);
    assert.equal(children[1].stdioMode, "ignore");
    children[1].emit("exit", 0, null);
    guard.stop();
    await delay(25);
    assert.equal(children.length, 2);
  } finally { guard.stop(); }
});
