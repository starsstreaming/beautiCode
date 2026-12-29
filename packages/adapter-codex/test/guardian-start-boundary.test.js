import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { handoffCodexGuardian } from "../../../integrations/codex-desktop/guardian-handoff.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-start-lease-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "hosts", "codex");
  await fs.mkdir(dir, { recursive: true });
  const helperHome = path.join(root, "codex-plugin");
  const guardianLock = path.join(dir, "guardian.lock");
  const namespaceLock = path.join(dir, "injector.lock");
  const expectedGuardian = path.join(helperHome, "versions", "v-current", "codex-watchdog.mjs");
  const pending = path.join(dir, "handoff.json");
  let clock = Date.now();
  const owner = { pid: 7402, startedAt: new Date(clock).toISOString(), nonce: "ab".repeat(16) };
  const writes = [];
  const opts = {
    helperHome, guardianLock, namespaceLock, platform: "win32",
    now: () => clock, sleep: async ms => { clock += ms; },
    pidAlive: () => true,
    listProcesses: () => [],
    killProcess: () => assert.fail("no stop allowed"),
    inspectProcess: () => ({ commandLine: 'node "' + expectedGuardian + '"', createdAtMs: clock - 5000 }),
    activateRuntime: () => { writes.push("activate"); },
    startGuardian: () => { writes.push("start"); },
  };
  return { opts, owner, expectedGuardian, pending, writes };
}

test("an expired owner does not cancel a newer pending startup", async t => {
  const { opts, owner, pending, writes } = await fixture(t);
  opts.pidAlive = () => false;
  await fs.writeFile(opts.guardianLock, JSON.stringify(owner));
  const raw = JSON.stringify({ startedAtMs: opts.now(), expiresAtMs: opts.now() + 5000 });
  await fs.writeFile(pending, raw);
  assert.equal((await handoffCodexGuardian(opts)).reason, "guardian-starting");
  assert.equal(await fs.readFile(pending, "utf8"), raw);
  assert.deepEqual(writes, []);
});

test("an ambiguous dispatch error still reserves the pending startup window", async t => {
  const { opts, writes } = await fixture(t);
  await assert.rejects(handoffCodexGuardian({ ...opts, startGuardian: () => { throw Error("reply lost"); } }), /reply lost/);
  assert.equal((await handoffCodexGuardian(opts)).reason, "guardian-starting");
  assert.deepEqual(writes, ["activate"]);
});

for (const mode of ["live", "unreadable", "partial"]) {
  test("a remaining injector lease blocks activation: " + mode, async t => {
    const { opts, owner, writes } = await fixture(t);
    opts.inspectProcess = () => {
      if (mode === "unreadable") throw Error("busy");
      return { commandLine: 'node "' + path.join(opts.helperHome, "watch-host.mjs") + '"', createdAtMs: opts.now() - 5000 };
    };
    const content = mode === "partial" ? "{" : JSON.stringify(owner);
    await fs.writeFile(opts.namespaceLock, content);
    assert.equal((await handoffCodexGuardian(opts)).started, false);
    assert.deepEqual(writes, []);
    assert.equal(await fs.readFile(opts.namespaceLock, "utf8"), content);
  });
}

test("a competing guardian during the last census is preserved, even when it immediately exits", async t => {
  const { opts, writes, expectedGuardian } = await fixture(t);
  let reads = 0;
  opts.listProcesses = () => ++reads === 2 ? [{ ProcessId: 37652, Name: "node.exe",
    CommandLine: 'node "' + expectedGuardian + '"', CreatedAtMs: opts.now() - 1000 }] : [];
  assert.equal((await handoffCodexGuardian(opts)).reason, "guardian-reappeared");
  assert.deepEqual(writes, []);
});

for (const mode of ["older version", "absent", "changed nonce", "unknown creation", "unknown lease time", "current"]) {
  test("dispatch success needs a stable guardian for the activated version: " + mode, async t => {
    const { opts, owner, expectedGuardian, writes } = await fixture(t);
    const actual = mode === "older version" ? expectedGuardian.replace("v-current", "v-old") : expectedGuardian;
    let probes = 0;
    opts.startGuardian = async () => {
      writes.push("start");
      if (mode !== "absent") await fs.writeFile(opts.guardianLock, JSON.stringify({
        ...owner, startedAt: mode === "unknown lease time" ? undefined : owner.startedAt,
      }));
    };
    opts.inspectProcess = async () => {
      probes++;
      if (mode === "changed nonce") {
        await fs.writeFile(opts.guardianLock, JSON.stringify({ ...owner, nonce: probes.toString(16).padStart(32, "0") }));
      }
      return { commandLine: 'node "' + actual + '"', createdAtMs: mode === "unknown creation" ? null : opts.now() - 5000 };
    };
    const result = await handoffCodexGuardian({ ...opts, expectedGuardian });
    assert.equal(result.started, mode === "current");
    if (mode === "current") assert.ok(probes >= 2);
    else assert.match(result.reason, /guardian/);
    assert.deepEqual(writes, ["activate", "start"]);
  });
}
