import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as quick from "../../../scripts/quick-launch.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc tray "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
    return target;
  };
  const entry = file("WorkBuddy.exe");
  const running = file("versions/5.13.2/WorkBuddy-app.exe");
  const calls = [];
  const adapter = {
    ensureWorkBuddyCdp: async options => {
      assert.equal(options.launch, false);
      assert.equal(options.restartIfBlind, false);
      return { port: 9360, launched: false };
    },
    findWorkBuddyExecutable: () => entry,
    launchWorkBuddyWithCdp: async (port, launcher) => { calls.push({ port, launcher }); },
  };
  return { file, entry, running, calls, adapter };
}

test("explicit WorkBuddy shortcut wakes the existing tray instance via its user launcher", async t => {
  const { entry, running, calls, adapter } = fixture(t);
  const result = await quick.wakeWorkBuddyFromTray(adapter, async port => {
    assert.equal(port, 9360);
    return { executable: running, hidden: true };
  });
  assert.equal(result, "restore-requested");
  assert.deepEqual(calls, [{ port: 9360, launcher: entry }]);
});

test("WorkBuddy shortcut leaves visible, unknown and other installations alone", async t => {
  const { file, entry, running, calls, adapter } = fixture(t);
  for (const answer of [
    null, { executable: entry, hidden: false }, { executable: running, hidden: false },
    { executable: running }, { executable: "relative/WorkBuddy.exe", hidden: true },
    { executable: file("elsewhere/WorkBuddy.exe"), hidden: true },
    { executable: file("versions/development/WorkBuddy-app.exe"), hidden: true },
    { executable: file("versions/5.13.2/another.exe"), hidden: true },
  ]) {
    assert.notEqual(await quick.wakeWorkBuddyFromTray(adapter, async () => answer), "restore-requested");
  }
  adapter.ensureWorkBuddyCdp = async () => { throw new Error("endpoint closed"); };
  assert.equal(await quick.wakeWorkBuddyFromTray(adapter), "unverified");
  assert.deepEqual(calls, []);
});
