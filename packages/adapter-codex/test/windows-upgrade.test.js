import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as runtimeApi from "../../../scripts/portable-runtime.mjs";
import { installWindowsRuntime } from "../../../integrations/codex-desktop/windows-upgrade.mjs";
import { acquireUpgradeLock } from "../../../integrations/codex-desktop/lifecycle.mjs";

for (const mode of ["starter", "run key", "refused", "external edit", "new guardian", "ambiguous spawn", "success",
  "late run", "late starter", "unwritten pointer", "CIM refused", "reply mismatch", "unmarked failure"]) {
  test("Windows activation under upgrade lock: " + mode, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-switch-"));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const home = path.join(root, "codex");
    const starter = path.join(home, "start-watch.ps1");
    const upgradeLock = path.join(root, "hosts", "codex", "upgrade.lock");
    const entrypoint = "codex-watchdog.mjs";
    const source = path.join(root, "source");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, entrypoint), "fixture");
    const stage = async () => {
      const r = await runtimeApi.syncStableRuntime({sourceRoot:source, stableRoot:root, host:"codex", entrypoint, activate:false});
      r.launcher = path.join(home, "launcher.ps1");
      return r;
    };
    const old = await stage();
    const portable = {...runtimeApi, activateStableRuntime: (r,options) =>
      runtimeApi.activateStableRuntime(r, {...options,runningCommands:()=>[]})};
    await portable.activateStableRuntime(old);
    await fs.writeFile(starter, "old starter");
    await fs.writeFile(old.launcher, "old launcher");
    const runtime = await stage();
    const newStarter = runtimeApi.renderCodexStarter({ launcher: runtime.launcher });
    const newRun = `powershell.exe -NoProfile -WindowStyle Hidden -File "${starter}"`;
    if (mode === "unwritten pointer") {
      portable.activateStableRuntime = async () => {
        const pointer = { schema: runtimeApi.RUNTIME_SCHEMA, host: runtime.host, version: runtime.version, entrypoint };
        await fs.writeFile(runtime.pointerPath, JSON.stringify(pointer, null, 2) + "\n");
        throw Error("external activation");
      };
    }
    const current = async () => JSON.parse(await fs.readFile(old.pointerPath,"utf8")).version;
    const launches = [];
    let running = true, run = null;
    const runKey = {
      async read(){ return run; },
      async restore(value){
        run = value;
        if (value && mode === "run key") throw Error("registry failed");
        if (value && mode === "external edit") {
          await fs.writeFile(starter, "external");
          throw Error("registry failed");
        }
      },
    };
    portable.writeTextAtomic = async (file,data) => {
      if (file === starter && data !== "old starter" && ["starter","new guardian"].includes(mode)) {
        assert.equal(await current(),runtime.version);
        if (mode === "new guardian") running = true;
        throw Error("script failed");
      }
      return runtimeApi.writeTextAtomic(file,data);
    };
    let time = Date.now();
    const held = mode === "refused" && await acquireUpgradeLock(upgradeLock);
    const install = () => installWindowsRuntime({
      runtime, starter, runKey, portable, helperHome:home, stableHostRoot:home, upgradeLock,
      guardianLock:path.join(root,"hosts","codex","guardian.lock"),
      platform:"win32", now:()=>time, sleep:async ms=>{time+=ms;},
      listProcesses:()=>running ? [{ProcessId:6047, Name:"node.exe",
        CommandLine:`node "${path.join(home,entrypoint)}"`, CreatedAtMs:time-5000}] : [],
      killProcess:async()=>{
        running=false;
        if (mode === "late run") run = newRun;
        if (mode === "late starter") await fs.writeFile(starter, newStarter);
      },
      startGuardian:async()=>{
        assert.equal(await acquireUpgradeLock(upgradeLock), null);
        assert.equal(running,false);
        launches.push(await current());
        if (launches.length === 1 && ["CIM refused", "reply mismatch", "unmarked failure"].includes(mode)) {
          const stdout = mode === "unmarked failure" ? "" : mode === "CIM refused" ? "guardian-create:2\r\n" : "guardian-create:4\r\n";
          throw Object.assign(Error("dispatch failed"), { status: 2, stdout: Buffer.from(stdout) });
        }
        running=true;
        if (mode === "ambiguous spawn") throw Error("spawn response lost");
      },
    });
    if (["late run", "late starter", "unwritten pointer"].includes(mode)) {
      await assert.rejects(install, /恢复未完成/);
      assert.equal(run, mode === "late run" ? newRun : null);
      assert.equal(await fs.readFile(starter, "utf8"), mode === "late starter" ? newStarter : "old starter");
      assert.equal(await current(), mode === "unwritten pointer" ? runtime.version : old.version);
      assert.deepEqual(launches, []);
      return;
    }
    if (mode === "CIM refused") {
      await assert.rejects(install, /无法创建/);
      assert.equal(await current(), old.version);
      assert.equal(await fs.readFile(old.launcher, "utf8"), "old launcher");
      assert.equal(await fs.readFile(starter, "utf8"), "old starter");
      assert.equal(run, null);
      assert.deepEqual(launches, [runtime.version, old.version]);
      assert.equal(running, true);
      return;
    }
    if (["ambiguous spawn", "reply mismatch", "unmarked failure"].includes(mode)) {
      await assert.rejects(install, mode === "ambiguous spawn" ? /spawn response lost/ : /dispatch failed/);
      assert.deepEqual(launches,[runtime.version]);
      assert.equal(await current(),runtime.version);
      await fs.access(path.join(runtime.activeRoot,entrypoint));
      await fs.access(path.join(path.dirname(upgradeLock),"handoff.json"));
      return;
    }
    if (mode === "success") {
      assert.equal((await install()).started,true);
      assert.deepEqual(launches,[runtime.version]);
      assert.equal(await current(),runtime.version);
      return;
    }
    try {
      await assert.rejects(install, mode === "refused" ? /升级未完成.*upgrade-in-progress/ :
        ["external edit","new guardian"].includes(mode) ? /恢复未完成/ : /script failed|registry failed/);
    } finally { if (held) await held.release(); }
    assert.equal(await current(),old.version);
    await fs.access(path.join(old.activeRoot,entrypoint));
    assert.equal(await fs.readFile(old.launcher,"utf8"),"old launcher");
    assert.equal(await fs.readFile(starter,"utf8"),mode==="external edit"?"external":"old starter");
    assert.equal(run,null);
    assert.deepEqual(launches,["starter","run key"].includes(mode)?[old.version]:[]);
    if(mode==="refused")assert.equal(running,true);
  });
}
