import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import * as api from "../../../scripts/portable-runtime.mjs";
import { installWindowsRuntime } from "../../../integrations/codex-desktop/windows-upgrade.mjs";

for (const mode of ["success", "unknown", "refused", "wrong-version"]) {
  test("Windows installer hands off a running guardian on consecutive upgrades: " + mode, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-reinstall-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const home = path.join(root, "codex");
    const sourceRoot = path.join(root, "source");
    const starter = path.join(home, "start-watch.ps1");
    const entrypoint = "codex-watchdog.mjs";
    const guardianLock = path.join(root, "hosts", "codex", "guardian.lock");
    await fs.mkdir(sourceRoot);
    const portable = { ...api, activateStableRuntime: (runtime, options) =>
      api.activateStableRuntime(runtime, { ...options, runningCommands: () => [] }) };
    let time = Date.now(), pid = 7260, live, login = null, phase = "initial";
    const stops = [], starts = [];
    const current = async () => JSON.parse(await fs.readFile(path.join(home, "current.json"), "utf8")).version;
    const install = async () => {
      await fs.writeFile(path.join(sourceRoot, entrypoint), randomUUID());
      const runtime = await api.syncStableRuntime({ sourceRoot, stableRoot: root, host: "codex", entrypoint, activate: false });
      runtime.launcher = path.join(home, "launcher.ps1");
      const expectedGuardian = path.join(runtime.activeRoot, entrypoint);
      await installWindowsRuntime({
        runtime, portable, starter, expectedGuardian, helperHome: home, stableHostRoot: home, guardianLock,
        platform: "win32", now: () => time, sleep: async ms => { time += ms; },
        runKey: { read: async () => login, restore: async value => { login = value; } },
        listProcesses: () => live ? [live] : [],
        pidAlive: id => id === live?.pid,
        inspectProcess: id => {
          if (phase === "unknown") throw Error("CIM interrupted");
          return live?.pid === id ? live : null;
        },
        killProcess: async id => {
          assert.equal(id, live.pid);
          stops.push(id);
          live = null;
          await fs.unlink(guardianLock);
        },
        startGuardian: async () => {
          assert.ok(!live);
          const version = await current();
          starts.push(version);
          if (phase === "refused" && version === runtime.version) return false;
          const target = phase === "wrong-version" ? starts[0] : version;
          const script = path.join(home, "versions", target, entrypoint);
          live = { pid: ++pid, name: "node.exe", executablePath: "node.exe",
            commandLine: 'node "' + script + '"', createdAtMs: time };
          await fs.writeFile(guardianLock, JSON.stringify({ pid, nonce: randomUUID(), startedAt: new Date(time).toISOString() }), { flag: "wx" });
        },
      });
      return runtime.version;
    };
    const initial = await install();
    const before = await fs.readFile(guardianLock, "utf8");
    phase = mode;
    if (mode === "success") {
      const second = await install();
      const third = await install();
      assert.deepEqual(starts, [initial, second, third]);
      assert.deepEqual(stops, [7261, 7262]);
      assert.equal(await current(), third);
      assert.equal(JSON.parse(await fs.readFile(guardianLock, "utf8")).pid, 7263);
      assert.ok(live.commandLine.includes(third));
    } else {
      await assert.rejects(install, mode === "wrong-version" ? /guardian-version-mismatch/ : /守护|升级/);
      if (mode === "unknown") {
        assert.deepEqual(stops, []);
        assert.equal(await fs.readFile(guardianLock, "utf8"), before);
      }
      if (mode === "refused") assert.deepEqual(starts.slice(-1), [initial]);
      if (mode !== "wrong-version") assert.equal(await current(), initial);
      assert.ok(live.commandLine.includes(initial));
      await fs.access(path.join(home, "versions", initial, entrypoint));
    }
  });
}
