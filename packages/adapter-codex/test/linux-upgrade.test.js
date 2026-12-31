import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as api from "../../../scripts/portable-runtime.mjs";
import { createXdgAutostartAdapter } from "../../../scripts/xdg-autostart.mjs";
import { installLinuxRuntime } from "../../../integrations/codex-desktop/linux-upgrade.mjs";
import { acquireUpgradeLock } from "../../../integrations/codex-desktop/lifecycle.mjs";

for (const scenario of ["foreign", "write", "custom-node", "partial-write", "refused", "external-edit", "other-version", "idle", "success"]) {
  test("XDG upgrade inside the guardian lease: " + scenario, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-xdg-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const sourceRoot = path.join(root, "src");
    const host = "codex-plugin", entrypoint = "codex-watchdog.mjs", nodePath = "/usr/bin/node";
    await fs.mkdir(sourceRoot);
    await fs.writeFile(path.join(sourceRoot, entrypoint), "fixture");
    const stage = async () => {
      const item = await api.syncStableRuntime({ sourceRoot, stableRoot: root, host, entrypoint, activate: false });
      item.launcher = path.join(item.hostRoot, "launcher.sh");
      return item;
    };
    const old = await stage();
    await api.activateStableRuntime(old, { nodePath, runningCommands: () => [] });
    const runtime = await stage();
    const xdgPath = path.join(root, "owned.desktop");
    const launcher = process.platform === "win32" ? "/fixture/launcher.sh" : runtime.launcher;
    const renderXdgDesktopEntry = options => api.renderXdgDesktopEntry({ ...options, launcher });
    const before = scenario === "foreign" ? "[Desktop Entry]\nExec=/other/program\n"
      : renderXdgDesktopEntry({ name: "previous" });
    await fs.writeFile(xdgPath, before);
    const autostart = createXdgAutostartAdapter(launcher, { file: xdgPath });
    const originalWrite = autostart.write;
    const foreign = "[Desktop Entry]\nExec=/another/program\n";
    const readVersion = async () => JSON.parse(await fs.readFile(runtime.pointerPath, "utf8")).version;
    const original = await fs.readFile(runtime.pointerPath);
    const starts = [];
    const guardianLock = path.join(root, "hosts", "codex", "guardian.lock");
    const upgradeLock = path.join(path.dirname(guardianLock), "upgrade.lock");
    let stops = 0, clock = Date.now();
    const script = path.join(scenario === "other-version" ? runtime.activeRoot : old.activeRoot, entrypoint);
    const executable = scenario === "custom-node" ? path.join(root, "custom-runtime") : "node";
    const row = { ProcessId: 7321, Name: path.basename(executable), CommandLine: '"' + executable + '" "' + script + '"',
      ExecutablePath: executable, Argv: [executable, script], CreatedAtMs: clock - 5000 };
    const portable = {
      ...api, renderXdgDesktopEntry,
      activateStableRuntime: async (candidate, options) => {
        assert.equal(await acquireUpgradeLock(upgradeLock), null);
        await api.activateStableRuntime(candidate, { ...options, runningCommands: () => [] });
        if (scenario === "external-edit") await fs.writeFile(xdgPath, foreign);
      },
    };
    autostart.write = content => {
      if (content !== before && ["idle", "write", "custom-node", "other-version"].includes(scenario)) throw Error("write failed");
      originalWrite(content);
      if (content !== before && scenario === "partial-write") throw Error("write interrupted");
    };
    const install = () => installLinuxRuntime({
      runtime, portable, nodePath, autostart, helperHome: runtime.hostRoot, guardianLock,
      env: scenario === "custom-node" ? { BEAUTICODE_NODE_PATH: executable } : {},
      now: () => clock, sleep: async ms => { clock += ms; },
      listProcesses: () => !stops && scenario !== "idle" ? [row] : [],
      killProcess: () => { stops++; },
      startGuardian: async () => {
        assert.equal(await acquireUpgradeLock(upgradeLock), null);
        starts.push(await readVersion());
        return scenario !== "refused" || starts.length > 1;
      },
    });
    if (scenario === "success") {
      assert.equal((await install()).started, true);
      assert.deepEqual(starts, [runtime.version]);
      assert.equal(await readVersion(), runtime.version);
      assert.equal(autostart.isOwned(), true);
      return;
    }
    await assert.rejects(install, scenario === "foreign" ? /not owned/ : /write|恢复未完成|无法创建/);
    assert.equal(stops, ["foreign", "idle"].includes(scenario) ? 0 : 1);
    assert.deepEqual(await fs.readFile(runtime.pointerPath), original);
    assert.equal(await fs.readFile(xdgPath, "utf8"), scenario === "external-edit" ? foreign : before);
    const expected = scenario === "refused" ? [runtime.version, old.version] :
      ["write", "partial-write", "custom-node"].includes(scenario) ? [old.version] : [];
    assert.deepEqual(starts, expected);
  });
}
