import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureWorkBuddyCdp } from "../dist/index.js";

for (const scenario of ["version", "other installation", "redirected version", "port failure", "PID reuse"]) {
  test("verify running installation before restart: " + scenario, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-match-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const active = path.join(root, "new");
    const other = path.join(root, "old");
    const version = path.join(active, "app-1.2.3");
    await fs.mkdir(active);
    await fs.mkdir(other);
    if (scenario === "redirected version") {
      await fs.symlink(other, version, process.platform === "win32" ? "junction" : "dir");
    } else await fs.mkdir(version);
    const launcher = path.join(scenario === "other installation" ? other : active, "WorkBuddy.exe");
    const main = path.join(version, "WorkBuddy-app.exe");
    await fs.writeFile(main, "fixture");
    await fs.writeFile(launcher, "fixture");
    const calls = [];
    const proc = { pid: 77, name: "WorkBuddy-app.exe", executablePath: main,
      commandLine: `"${main}"`, port: null, createdAtMs: 1000 };
    let scans = 0;
    const run = () => ensureWorkBuddyCdp({ deps: {
      discover: async () => null, listProcesses: async () =>
        [scenario === "PID reuse" && scans++ ? {...proc, createdAtMs:1001} : proc],
      findExecutable: () => launcher, now: () => 1001,
      pickPort: async () => { if (scenario === "port failure") throw new Error("no port"); return 9335; },
      stopFreshProcess: async () => { calls.push("stop"); return true; },
      launchWithCdp: async (_, file) => { calls.push(file); }, waitForCdp: async () => ({port:9335}),
    } });
    if (scenario === "version") {
      assert.equal((await run()).restarted, true);
      assert.deepEqual(calls, ["stop", launcher]);
    } else {
      const code = scenario === "PID reuse" ? "already-running-without-cdp" : "installation-mismatch";
      await assert.rejects(run, scenario === "port failure" ? /no port/ : {code});
      assert.deepEqual(calls, []);
    }
  });
}

test("Windows cross-drive launcher mismatch never stops or starts either client", {
  skip: process.platform !== "win32",
}, async t => {
  const {default: sync} = await import("node:fs");
  const main = "D:\\WorkBuddy\\1.2.3\\WorkBuddy-app.exe";
  const old = "C:\\WorkBuddy\\WorkBuddy.exe";
  const stat = sync.statSync, real = sync.realpathSync.native;
  t.mock.method(sync, "statSync", (p,...rest) => [main,old].includes(p) ? {isFile:()=>true} : stat(p,...rest));
  t.mock.method(sync.realpathSync, "native", (p,...rest) => [main,old].includes(p) ? p : real(p,...rest));
  const calls = [];
  const proc = {pid:77, name:"WorkBuddy-app.exe", executablePath:main,
    commandLine:'"' + main + '"', port:null, createdAtMs:1000};
  await assert.rejects(ensureWorkBuddyCdp({deps:{
    discover:async()=>null, listProcesses:async()=>[proc], findExecutable:()=>old,
    now:()=>1001, pickPort:async()=>9335,
    stopFreshProcess:async()=>{calls.push("stop"); return true;},
    launchWithCdp:async()=>{calls.push("start");}, waitForCdp:async()=>null,
  }}), {code:"installation-mismatch"});
  assert.deepEqual(calls, []);
});

test("seeing the WorkBuddy-app main process does not make it a restartable launcher", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-role-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const main = path.join(root, "WorkBuddy-app.exe");
  await fs.writeFile(main, "inert fixture; never executed");
  let stopped = 0;
  let launched = 0;
  const proc = { pid: 77, name: "WorkBuddy-app.exe", executablePath: main,
    commandLine: `"${main}"`, port: null, createdAtMs: 1000 };
  const options = { deps: { discover: async () => null, listProcesses: async () => [proc],
    findExecutable: () => null, now: () => 1001, pickPort: async () => 9335,
    stopFreshProcess: async () => { stopped++; return true; },
    launchWithCdp: async () => { launched++; }, waitForCdp: async () => null } };
  await assert.rejects(() => ensureWorkBuddyCdp(options), { code: "executable-not-found" });
  const other = path.join(root, "Different.exe");
  await fs.writeFile(other, "not a WorkBuddy launcher");
  proc.commandLine = '"' + other + '" --test';
  await assert.rejects(() => ensureWorkBuddyCdp(options), {code: "executable-not-found"});
  assert.equal(stopped, 0);
  assert.equal(launched, 0);
});
