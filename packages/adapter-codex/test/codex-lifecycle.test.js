import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acquireUpgradeLock,
  buildWindowsGuardianProcessRowsScript,
  buildWindowsInspectProcessScript,
  buildWindowsVerifiedTerminateScript,
  classifyCodexLock,
  handoffCodexGuardian,
  inspectCodexGuardianLock,
  isCodexGuardianCommand,
  isCodexHelperCommand,
  isCodexManagedProcess,
  parseLinuxProcessCreatedAtMs,
  recoverStaleCodexLock,
  recoverStaleCodexGuardianLock,
  stopInstalledCodexGuardians,
  stopInstalledCodexGuardiansVerified,
  tokenizeCommandLine,
} from "../../../integrations/codex-desktop/lifecycle.mjs";
import { acquireCodexGuardianLease, startCodexHelperWatchdog } from "../../../integrations/codex-desktop/codex-watchdog.mjs";
import {
  classifyCodexStartupProcess,
} from "../dist/startup-policy.js";

const HELPER_HOME = path.resolve(os.tmpdir(), "beautiCode", "codex-plugin");

test("second outer guardian cannot acquire a live lease", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-"));
  try {
    const first = await acquireCodexGuardianLease(root);
    try {
      await assert.rejects(() => acquireCodexGuardianLease(root), /running/);
    } finally {
      await first.release();
    }
    const second = await acquireCodexGuardianLease(root);
    await second.release();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("guardian lock with a reused unrelated live PID is reclaimable", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-stale-"));
  const lockPath = path.join(root, "hosts", "codex", "guardian.lock");
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, lock(process.pid));
    assert.equal(await recoverStaleCodexGuardianLock(lockPath, HELPER_HOME, {
      pidAlive: () => true,
      commandLine: () => 'node C:\\unrelated\\script.mjs',
    }), true);
    await assert.rejects(() => fs.access(lockPath));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("a live guardian launched from the versioned runtime retains its lease", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-versioned-"));
  const lockPath = path.join(root, "hosts", "codex", "guardian.lock");
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, lock(12345));
    const runtime = path.join(root, "runtime", "codex-plugin", "versions", "v1", "codex-watchdog.mjs");
    assert.equal(await recoverStaleCodexGuardianLock(lockPath, [HELPER_HOME, path.join(root, "runtime", "codex-plugin")], {
      pidAlive: () => true,
      commandLine: () => `node "${runtime}"`,
    }), false);
    assert.equal((await fs.readFile(lockPath, "utf8")).length > 0, true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("fresh partial guardian lock is never reclaimed", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-partial-"));
  const lockPath = path.join(root, "hosts", "codex", "guardian.lock");
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, "");
    assert.equal(await recoverStaleCodexGuardianLock(lockPath, HELPER_HOME), false);
    assert.equal(await fs.readFile(lockPath, "utf8"), "");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

function lock(pid) {
  return JSON.stringify({
    pid,
    nonce: "01234567-89ab-cdef-0123-456789abcdef",
    startedAt: new Date().toISOString(),
  });
}

test("Codex lock classifies dead and unrelated PIDs as stale", () => {
  assert.equal(
    classifyCodexLock(lock(999999), {
      helperHome: HELPER_HOME,
      pidAlive: () => false,
    }).status,
    "stale",
  );
  assert.equal(
    classifyCodexLock(lock(42), {
      helperHome: HELPER_HOME,
      pidAlive: () => true,
      commandLine: '"C:/Windows/System32/notepad.exe"',
    }).status,
    "stale",
  );
});

test("Codex lock recognizes only the installed helper command", () => {
  assert.equal(
    isCodexHelperCommand(
      `node "${HELPER_HOME}\\watch-host.mjs"`,
      HELPER_HOME,
    ),
    true,
  );
  assert.equal(
    classifyCodexLock(lock(42), {
      helperHome: HELPER_HOME,
      pidAlive: () => true,
      commandLine: `node "${HELPER_HOME}\\codex-watchdog.mjs"`,
    }).status,
    "owned",
  );
});

test("stale recovery is atomic and limited to the Codex host namespace", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-codex-lock-"));
  const namespace = path.join(root, "hosts", "codex");
  const unrelated = path.join(root, "unrelated.txt");
  const lockPath = path.join(namespace, "injector.lock");
  try {
    await fs.mkdir(namespace, { recursive: true });
    await fs.writeFile(lockPath, lock(999999), "utf8");
    await fs.writeFile(unrelated, "keep", "utf8");
    assert.equal(await recoverStaleCodexLock(lockPath, HELPER_HOME), true);
    await assert.rejects(() => fs.access(lockPath));
    assert.equal(await fs.readFile(unrelated, "utf8"), "keep");

    const unrelatedLock = path.join(root, "injector.lock");
    const unrelatedRaw = lock(999999);
    await fs.writeFile(unrelatedLock, unrelatedRaw, "utf8");
    assert.equal(await recoverStaleCodexLock(unrelatedLock, HELPER_HOME), false);
    assert.equal(await fs.readFile(unrelatedLock, "utf8"), unrelatedRaw);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.killed = false;
  }

  kill() {
    this.killed = true;
    return true;
  }
}

test("watchdog restarts helper after nonzero and zero exits, then stop prevents restart", async () => {
  const children = [];
  const calls = [];
  const watchdog = startCodexHelperWatchdog({
    node: "node",
    helper: "C:\\helper\\watch-host.mjs",
    restartDelayMs: 5,
    spawnImpl: (_node, args) => {
      calls.push(args);
      const child = new FakeChild(100 + children.length);
      children.push(child);
      return child;
    },
  });
  try {
    children[0].emit("exit", 7, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(children.length, 2);
    children[1].emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(children.length, 3);
    assert.equal(calls.every((args) => args[0] === "C:\\helper\\watch-host.mjs"), true);
    assert.equal(calls.some((args) => args.some((arg) => /(?:ChatGPT|Codex)\.exe/i.test(arg))), false);
    watchdog.stop();
    children[2].emit("exit", 1, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(children.length, 3);
  } finally {
    watchdog.stop();
  }
});

test("old blind Codex is never eligible for automatic repair after the fresh window", () => {
  const now = 100_000;
  assert.equal(
    classifyCodexStartupProcess(
      {
        pid: 31232,
        name: "ChatGPT.exe",
        executablePath: "C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe",
        commandLine: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe"',
        port: null,
        createdAtMs: now - 10_001,
      },
      now,
    ),
    "ignore-stale",
  );
});

test("Codex install and pack entries use the watchdog and atomic refresh", async () => {
  const cli = await fs.readFile(
    new URL("../../../integrations/codex-desktop/cli.js", import.meta.url),
    "utf8",
  );
  const pack = await fs.readFile(
    new URL("../../../scripts/pack-codex-plugin.mjs", import.meta.url),
    "utf8",
  );
  assert.match(cli, /codex-watchdog\.mjs/);
  assert.match(cli, /recoverStaleCodexLock/);
  assert.match(cli, /copyFileAtomic/);
  assert.match(cli, /temporaryVendor/);
  assert.match(pack, /codex-watchdog\.mjs/);
  assert.match(pack, /lifecycle\.mjs/);
});

test("A01: ordinary scripts referencing managed paths as arguments are never matched or stopped", () => {
  const chineseHome = "C:\\Users\\张三 李四\\AppData\\Local\\beautiCode\\codex-plugin";
  const otherHome = "D:\\Other Install\\beautiCode\\codex-plugin";
  const unrelatedRows = [
    { ProcessId: 1001, Name: "node.exe", CommandLine: `node "C:\\tools\\inspect.mjs" "${chineseHome}\\launcher.ps1"` },
    { ProcessId: 1002, Name: "node.exe", CommandLine: `node C:\\tools\\audit.mjs --path "${chineseHome}\\codex-watchdog.mjs"` },
    { ProcessId: 1003, Name: "node.exe", CommandLine: `node -e "console.log('${chineseHome.replaceAll("\\", "\\\\")}\\\\watch-host.mjs')"` },
    { ProcessId: 1004, Name: "node.exe", CommandLine: `node --require "${chineseHome}\\codex-watchdog.mjs" C:\\tools\\app.mjs` },
    { ProcessId: 1005, Name: "powershell.exe", CommandLine: `powershell.exe -NoProfile -Command "Get-Content '${chineseHome}\\start-watch.ps1'"` },
    { ProcessId: 1006, Name: "powershell.exe", CommandLine: `powershell.exe -NoProfile -File "C:\\tools\\check.ps1" "${chineseHome}\\launcher.ps1"` },
    { ProcessId: 1007, Name: "powershell.exe", CommandLine: `powershell.exe -NoProfile -File "${chineseHome}\\launcher.ps1" --quick-launch` },
    { ProcessId: 1008, Name: "node.exe", CommandLine: `node "${otherHome}\\codex-watchdog.mjs"` },
    { ProcessId: 1009, Name: "node.exe", CommandLine: `node "${chineseHome}\\versions\\..\\outside\\codex-watchdog.mjs"` },
  ];
  const managedRows = [
    { ProcessId: 2001, Name: "node.exe", CommandLine: `"C:\\Program Files\\nodejs\\node.exe" "${chineseHome}\\codex-watchdog.mjs"`, CreatedAtMs: 100_001 },
    { ProcessId: 2002, Name: "node-v24.16.0.exe", CommandLine: `"${chineseHome}\\node-v24.16.0.exe" "${chineseHome}\\versions\\v-1734-42-abcd1234\\codex-watchdog.mjs"`, CreatedAtMs: 100_002 },
    { ProcessId: 2003, Name: "node.exe", CommandLine: `C:\\Program Files\\nodejs\\node.exe "${chineseHome}\\versions\\v-1734-42-abcd1234\\watch-host.mjs"`, CreatedAtMs: 100_003 },
    { ProcessId: 2004, Name: "powershell.exe", CommandLine: `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${chineseHome}\\start-watch.ps1"`, CreatedAtMs: 100_004 },
    { ProcessId: 2005, Name: "pwsh.exe", CommandLine: `pwsh.exe -NoProfile -File "${chineseHome}\\launcher.ps1"`, CreatedAtMs: 100_005 },
  ];

  for (const row of unrelatedRows) {
    assert.equal(isCodexManagedProcess(row, [chineseHome], { platform: "win32" }), false, `must reject: ${row.CommandLine}`);
    assert.equal(isCodexHelperCommand(row.CommandLine, chineseHome, { platform: "win32" }), false);
    assert.equal(isCodexGuardianCommand(row.CommandLine, [chineseHome], { includeLaunchers: true, platform: "win32" }), false);
  }
  for (const row of managedRows) {
    assert.equal(isCodexManagedProcess(row, [chineseHome], { platform: "win32" }), true, `must accept: ${row.CommandLine}`);
  }

  const killed = [];
  const count = stopInstalledCodexGuardians(chineseHome, chineseHome, {
    platform: "win32",
    listProcesses: () => [...unrelatedRows, ...managedRows],
    killProcess: (pid) => { killed.push(pid); },
    excludePids: [process.pid],
  });
  assert.equal(count, managedRows.length);
  assert.deepEqual(killed, [2001, 2002, 2003, 2004, 2005]);
});

test("A01: verified stop distinguishes delayed exit, PID reuse, enumeration failure and timeout", async () => {
  const home = "C:\\Users\\中文 用户\\AppData\\Local\\beautiCode\\codex-plugin";
  const oldRow = {
    ProcessId: 3001,
    Name: "node.exe",
    CommandLine: `node "${home}\\versions\\v-1\\codex-watchdog.mjs"`,
    CreatedAtMs: 10_000,
  };
  const reusedUnrelatedRow = {
    ProcessId: 3001,
    Name: "node.exe",
    CommandLine: `node "C:\\tools\\unrelated.mjs" "${home}\\launcher.ps1"`,
    CreatedAtMs: 20_000,
  };

  // Delayed exit + PID reuse by unrelated process: kill once, confirm exited without killing reused PID.
  let now = 50_000;
  let poll = 0;
  const killed = [];
  const delayed = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 2_000,
    pollIntervalMs: 200,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => {
      poll += 1;
      if (poll <= 2) return [oldRow];
      return [reusedUnrelatedRow];
    },
    killProcess: (pid) => { killed.push(pid); },
  });
  assert.equal(delayed.status, "stopped");
  assert.deepEqual(killed, [3001]);

  // Enumeration failure must return "uncertain" and never look exited.
  const enumFailed = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 1_000,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => { throw new Error("CIM unavailable"); },
    killProcess: () => { assert.fail("must not kill when enumeration fails"); },
  });
  assert.equal(enumFailed.status, "uncertain");
  assert.equal(enumFailed.reason, "enumeration-failed");

  // Process refuses to exit before timeout -> "still-running".
  const stuckKilled = [];
  const stuck = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 600,
    pollIntervalMs: 200,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => [oldRow],
    killProcess: (pid) => { stuckKilled.push(pid); },
  });
  assert.equal(stuck.status, "still-running");
  assert.equal(stuck.reason, "stop-timeout");
  assert.equal(stuck.remaining.length, 1);
  assert.deepEqual(stuckKilled, [3001]);
});

test("A01: guardian lock inspection handles live lock, fresh partial, stale partial, PID reuse and uncertain probe", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-locks-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "codex-plugin");
  const lockPath = path.join(root, "hosts", "codex", "guardian.lock");
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let now = Date.now() + 60_000;

  // Fresh partial lock must not be deleted.
  await fs.writeFile(lockPath, '{"pid":', "utf8");
  const stat = await fs.stat(lockPath);
  const freshPartial = await inspectCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 1_000 });
  assert.equal(freshPartial.status, "fresh-partial");
  assert.equal(await recoverStaleCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 1_000 }), false);
  assert.equal(await fs.readFile(lockPath, "utf8"), '{"pid":');

  // Stale partial lock (>10s) is reclaimable.
  const stalePartial = await inspectCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 15_000 });
  assert.equal(stalePartial.status, "stale");
  assert.equal(await recoverStaleCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 15_000 }), true);
  await assert.rejects(() => fs.access(lockPath));

  // PID reused after lock startedAt (even if command matches) is detected via creation time.
  const startedAt = new Date(now - 20_000).toISOString();
  await fs.writeFile(lockPath, JSON.stringify({ pid: 4001, nonce: "01234567-89ab-cdef-0123-456789abcdef", startedAt }), "utf8");
  const reusedByTime = await inspectCodexGuardianLock(lockPath, [home], {
    now: () => now,
    pidAlive: () => true,
    inspectProcess: () => ({
      found: true,
      pid: 4001,
      commandLine: `node "${path.join(home, "codex-watchdog.mjs")}"`,
      createdAtMs: now - 5_000,
    }),
  });
  assert.equal(reusedByTime.status, "stale");
  assert.equal(reusedByTime.reason, "pid-reused-created-after-lock");

  // Uncertain probe failure fails closed.
  const uncertain = await inspectCodexGuardianLock(lockPath, [home], {
    now: () => now,
    pidAlive: () => true,
    inspectProcess: () => { throw new Error("access denied"); },
  });
  assert.equal(uncertain.status, "uncertain");
  assert.equal(await recoverStaleCodexGuardianLock(lockPath, [home], {
    now: () => now,
    pidAlive: () => true,
    inspectProcess: () => { throw new Error("access denied"); },
  }), false);
});

test("A01: upgrade handoff blocks on live/partial/uncertain locks and allows at most one concurrent winner", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-handoff-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "codex-plugin");
  const namespaceLock = path.join(root, "hosts", "codex", "injector.lock");
  const guardianLock = path.join(root, "hosts", "codex", "guardian.lock");
  const upgradeLock = path.join(root, "hosts", "codex", "upgrade.lock");
  await fs.mkdir(path.dirname(guardianLock), { recursive: true });
  let now = Date.now();

  // 1. Live guardian lease blocks second guardian even if process table looks empty.
  const liveOwner = JSON.stringify({ pid: 5001, nonce: "11111111-1111-1111-1111-111111111111", startedAt: new Date(now).toISOString() });
  await fs.writeFile(guardianLock, liveOwner, "utf8");
  let starts = 0;
  const blockedLive = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    platform: "win32",
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => [],
    killProcess: () => { assert.fail("no kill expected"); },
    pidAlive: (pid) => pid === 5001,
    inspectProcess: () => ({
      found: true,
      pid: 5001,
      commandLine: `node "${path.join(home, "codex-watchdog.mjs")}"`,
      createdAtMs: now - 1_000,
    }),
    startGuardian: () => { starts += 1; },
  });
  assert.equal(blockedLive.started, false);
  assert.equal(blockedLive.reason, "guardian-lease-owned");
  assert.equal(starts, 0);
  assert.equal(await fs.readFile(guardianLock, "utf8"), liveOwner);

  // 2. Fresh partial lock blocks launch and is preserved.
  await fs.writeFile(guardianLock, "", "utf8");
  const pstat = await fs.stat(guardianLock);
  const blockedPartial = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    platform: "win32",
    now: () => pstat.mtimeMs + 500,
    sleep: async () => {},
    listProcesses: () => [],
    killProcess: () => {},
    startGuardian: () => { starts += 1; },
  });
  assert.equal(blockedPartial.started, false);
  assert.equal(blockedPartial.reason, "fresh-partial-lock");
  assert.equal(starts, 0);
  assert.equal(await fs.readFile(guardianLock, "utf8"), "");

  // 3. Stale lock + delayed old guardian exit -> clean handoff; two concurrent upgrades yield at most one winner.
  await fs.writeFile(guardianLock, JSON.stringify({ pid: 999991, nonce: "22222222-2222-2222-2222-222222222222", startedAt: new Date(now - 60_000).toISOString() }), "utf8");
  let oldAlive = true;
  const killedPids = [];
  let concurrentStarts = 0;
  let releaseFirstStart;
  const firstStartGate = new Promise((resolve) => { releaseFirstStart = resolve; });
  const makeUpgrade = () => handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    platform: "win32",
    timeoutMs: 2_000,
    pollIntervalMs: 50,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    listProcesses: () => [
      { ProcessId: 6001, Name: "node.exe", CommandLine: `node "C:\\tools\\inspect.mjs" "${path.join(home, "launcher.ps1")}"`, CreatedAtMs: now - 5_000 },
      ...(oldAlive ? [{ ProcessId: 6002, Name: "node.exe", CommandLine: `node "${path.join(home, "codex-watchdog.mjs")}"`, CreatedAtMs: now - 5_000 }] : []),
    ],
    killProcess: (pid) => {
      killedPids.push(pid);
      if (pid === 6002) oldAlive = false;
    },
    pidAlive: () => false,
    startGuardian: async () => {
      concurrentStarts += 1;
      await firstStartGate;
    },
  });

  const pA = makeUpgrade();
  const pB = makeUpgrade();
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseFirstStart();
  const [rA, rB] = await Promise.all([pA, pB]);
  const winners = [rA, rB].filter((r) => r.started);
  const blocked = [rA, rB].filter((r) => !r.started);
  assert.equal(winners.length, 1, `expected exactly 1 winner, got: ${JSON.stringify([rA, rB])}`);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].reason, "upgrade-in-progress");
  assert.equal(concurrentStarts, 1);
  assert.deepEqual(killedPids, [6002]);
  assert.equal(killedPids.includes(6001), false);
});

test("A01 rework: unreadable createdAtMs fails closed without killing; PID reuse after enumeration is never killed", async () => {
  const home = "C:\\Users\\中文 用户\\AppData\\Local\\beautiCode\\codex-plugin";
  let now = 80_000;

  // 1. Codex review counterexample: PID 810 has null/missing CreatedAtMs -> must fail closed and NOT kill 810.
  const killedUnverified = [];
  let scanCount = 0;
  const unverified = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 1_000,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => {
      scanCount += 1;
      if (scanCount === 1) {
        return [{
          ProcessId: 810,
          Name: "node.exe",
          CommandLine: `node "${home}\\codex-watchdog.mjs"`,
          CreatedAtMs: null,
        }];
      }
      return [];
    },
    killProcess: (pid) => { killedUnverified.push(pid); },
  });
  assert.equal(unverified.status, "uncertain");
  assert.equal(unverified.reason, "process-identity-unverified");
  assert.deepEqual(killedUnverified, []);

  // 2. PID reuse between listProcesses() and killProcess() -> pre-kill inspectProcess sees new generation/unrelated process -> must NOT kill!
  const killedReused = [];
  let reusePoll = 0;
  const reused = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 1_000,
    pollIntervalMs: 100,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => {
      reusePoll += 1;
      if (reusePoll === 1) {
        return [{
          ProcessId: 811,
          Name: "node.exe",
          CommandLine: `node "${home}\\codex-watchdog.mjs"`,
          CreatedAtMs: 50_000,
        }];
      }
      return [{
        ProcessId: 811,
        Name: "node.exe",
        CommandLine: 'node "C:\\tools\\unrelated.mjs"',
        CreatedAtMs: 79_999,
      }];
    },
    inspectProcess: (pid) => ({
      found: true,
      pid,
      name: "node.exe",
      commandLine: 'node "C:\\tools\\unrelated.mjs"',
      createdAtMs: 79_999,
    }),
    killProcess: (pid) => { killedReused.push(pid); },
  });
  assert.equal(reused.status, "stopped");
  assert.deepEqual(killedReused, []);

  // 3. Pre-kill inspectProcess throws or returns unreadable createdAtMs -> fail closed without kill.
  const killedOnInspectError = [];
  const inspectErr = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 500,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => [{
      ProcessId: 812,
      Name: "node.exe",
      CommandLine: `node "${home}\\codex-watchdog.mjs"`,
      CreatedAtMs: 50_000,
    }],
    inspectProcess: () => { throw new Error("access denied"); },
    killProcess: (pid) => { killedOnInspectError.push(pid); },
  });
  assert.equal(inspectErr.status, "uncertain");
  assert.equal(inspectErr.reason, "process-identity-unverified");
  assert.deepEqual(killedOnInspectError, []);

  // 4. Default Windows termination script verifies ProcessId, CreationDate generation, and exact CommandLine before Terminate.
  const script = buildWindowsVerifiedTerminateScript({
    pid: 813,
    createdAtMs: 1735000000123,
    commandLine: `node "${home}\\codex-watchdog.mjs"`,
  });
  assert.match(script, /ProcessId = ' \+ 813/);
  assert.match(script, /CreationDate/);
  assert.match(script, /1735000000123/);
  assert.match(script, /identity-mismatch/);
  assert.match(script, /Invoke-CimMethod -InputObject \$p -MethodName Terminate/);
});

test("A01 rework: pre-stop lock guard and second upgrade before new guardian acquires guardian.lock", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-boot-race-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "codex-plugin");
  const namespaceLock = path.join(root, "hosts", "codex", "injector.lock");
  const guardianLock = path.join(root, "hosts", "codex", "guardian.lock");
  const upgradeLock = path.join(root, "hosts", "codex", "upgrade.lock");
  await fs.mkdir(path.dirname(guardianLock), { recursive: true });
  let now = 200_000;

  // 1. Fresh-partial guardian.lock blocks BEFORE enumerating or killing anything.
  await fs.writeFile(guardianLock, '{"pid":', "utf8");
  const pstat = await fs.stat(guardianLock);
  let listCalled = 0;
  const preBlocked = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    platform: "win32",
    now: () => pstat.mtimeMs + 100,
    sleep: async () => {},
    listProcesses: () => { listCalled += 1; return []; },
    killProcess: () => { assert.fail("must not kill when guardian.lock is fresh-partial"); },
    startGuardian: () => { assert.fail("must not start when guardian.lock is fresh-partial"); },
  });
  assert.equal(preBlocked.started, false);
  assert.equal(preBlocked.reason, "fresh-partial-lock");
  assert.equal(listCalled, 0);
  await fs.rm(guardianLock, { force: true });

  // 2. First upgrade starts guardian #1 asynchronously (guardian.lock not written yet).
  let starts = 0;
  const kills = [];
  const first = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    pendingHandoffMs: 8_000,
    platform: "win32",
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => [],
    killProcess: (pid) => { kills.push(pid); },
    startGuardian: async () => { starts += 1; },
  });
  assert.equal(first.started, true);
  assert.equal(starts, 1);

  // 3. Second upgrade 500ms later while guardian.lock is still absent -> blocked as "guardian-starting", zero kills, zero second start.
  now += 500;
  const second = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    pendingHandoffMs: 8_000,
    platform: "win32",
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => [{
      ProcessId: 9001,
      Name: "powershell.exe",
      CommandLine: `powershell.exe -NoProfile -File "${path.join(home, "start-watch.ps1")}"`,
      CreatedAtMs: now - 400,
    }],
    killProcess: (pid) => { kills.push(pid); },
    startGuardian: async () => { starts += 1; },
  });
  assert.equal(second.started, false);
  assert.equal(second.reason, "guardian-starting");
  assert.equal(starts, 1);
  assert.deepEqual(kills, []);

  // 4. Once the pending window expires (guardian failed to boot) or guardian acquires guardian.lock, a new upgrade succeeds.
  now += 10_000;
  const third = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    pendingHandoffMs: 8_000,
    platform: "win32",
    now: () => now,
    sleep: async (ms) => { now += ms; },
    listProcesses: () => [],
    killProcess: (pid) => { kills.push(pid); },
    startGuardian: async () => { starts += 1; },
  });
  assert.equal(third.started, true);
  assert.equal(starts, 2);
});

test("A01 v5n: Windows UTF-8 CIM scripts decode ASCII/Chinese/versioned self-check paths and fail closed on unreadable CP936 output", async (t) => {
  // 1. All Windows CIM PowerShell scripts explicitly enforce UTF-8 output encoding.
  for (const script of [
    buildWindowsInspectProcessScript(1234),
    buildWindowsGuardianProcessRowsScript(),
    buildWindowsVerifiedTerminateScript({
      pid: 1234,
      createdAtMs: 1735000000123,
      commandLine: 'node "C:\\中文 目录\\codex-watchdog.mjs"',
    }),
  ]) {
    assert.match(script, /\[Console\]::OutputEncoding=\[Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.match(script, /\$OutputEncoding=\[Text\.UTF8Encoding\]::new\(\$false\)/);
  }

  // 2. Unreadable / CP936-corrupted (U+FFFD) process output MUST fail closed as uncertain:
  //    never reclaim live lock, never terminate, never launch second guardian!
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-utf8-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "中文 目录");
  const guardianLock = path.join(home, "hosts", "codex", "guardian.lock");
  const namespaceLock = path.join(home, "hosts", "codex", "injector.lock");
  const upgradeLock = path.join(home, "hosts", "codex", "upgrade.lock");
  await fs.mkdir(path.dirname(guardianLock), { recursive: true });
  await fs.writeFile(
    guardianLock,
    JSON.stringify({ pid: 4321, startedAt: new Date().toISOString() }),
    "utf8",
  );

  const garbledCmd = `node "${root}\\\uFFFD\uFFFD \uFFFD\uFFFD\\codex-watchdog.mjs"`;
  const inspectedGarbled = await inspectCodexGuardianLock(guardianLock, [home], {
    platform: "win32",
    pidAlive: () => true,
    inspectProcess: () => ({
      found: true,
      pid: 4321,
      name: "node.exe",
      commandLine: garbledCmd,
      createdAtMs: Date.now() - 1_000,
    }),
  });
  assert.equal(inspectedGarbled.status, "uncertain");
  assert.equal(inspectedGarbled.reason, "command-unreadable");

  const reclaimed = await recoverStaleCodexGuardianLock(guardianLock, [home], {
    platform: "win32",
    pidAlive: () => true,
    inspectProcess: () => ({
      found: true,
      pid: 4321,
      name: "node.exe",
      commandLine: garbledCmd,
      createdAtMs: Date.now() - 1_000,
    }),
  });
  assert.equal(reclaimed, false);
  assert.equal(fsSync.existsSync(guardianLock), true, "garbled probe must NOT delete live guardian.lock");

  let garbledKills = 0;
  let garbledStarts = 0;
  const handoffBlocked = await handoffCodexGuardian({
    helperHome: home,
    namespaceLock,
    guardianLock,
    upgradeLock,
    platform: "win32",
    pidAlive: () => true,
    inspectProcess: () => ({
      found: true,
      pid: 4321,
      name: "node.exe",
      commandLine: garbledCmd,
      createdAtMs: Date.now() - 1_000,
    }),
    listProcesses: () => [],
    killProcess: () => { garbledKills += 1; },
    startGuardian: () => { garbledStarts += 1; },
  });
  assert.equal(handoffBlocked.started, false);
  assert.equal(handoffBlocked.reason, "command-unreadable");
  assert.equal(garbledKills, 0);
  assert.equal(garbledStarts, 0);

  // Also verify stopInstalledCodexGuardiansVerified fails closed when pre-kill inspect returns garbled U+FFFD output.
  const verifyKills = [];
  const verifyRes = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32",
    timeoutMs: 500,
    listProcesses: () => [{
      ProcessId: 4322,
      Name: "node.exe",
      CommandLine: `node "${home}\\codex-watchdog.mjs"`,
      CreatedAtMs: Date.now() - 2_000,
    }],
    inspectProcess: () => ({
      found: true,
      pid: 4322,
      name: "node.exe",
      commandLine: garbledCmd,
      createdAtMs: Date.now() - 2_000,
    }),
    killProcess: (pid) => { verifyKills.push(pid); },
  });
  assert.equal(verifyRes.status, "uncertain");
  assert.deepEqual(verifyKills, []);

  // 3. Real short-lived Node self-check process on Windows (queries ONLY its own PID and its own temp guardian.lock):
  //    covers ASCII with space, Chinese with space, and Chinese parent with versioned runtime directory.
  if (process.platform === "win32") {
    const { execFileSync } = await import("node:child_process");
    const lifecycleUrl = new URL("../../../integrations/codex-desktop/lifecycle.mjs", import.meta.url).href;
    const cases = [
      { label: "ASCII folder", homeRel: "ASCII folder", scriptRel: "codex-watchdog.mjs" },
      { label: "中文 目录", homeRel: "中文 目录", scriptRel: "codex-watchdog.mjs" },
      {
        label: "中文 版本目录",
        homeRel: "中文 版本目录",
        scriptRel: path.join("versions", "v-20261225-100-abcdef01", "codex-watchdog.mjs"),
      },
    ];
    for (const item of cases) {
      const caseHome = path.join(root, item.homeRel);
      const scriptPath = path.join(caseHome, item.scriptRel);
      await fs.mkdir(path.dirname(scriptPath), { recursive: true });
      const selfCheckCode = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'import { execFileSync } from "node:child_process";',
        `import { processCommandLine, isCodexManagedProcess, inspectCodexGuardianLock } from ${JSON.stringify(lifecycleUrl)};`,
        'const home = process.argv[2];',
        // Establish the independent CIM baseline before timing production probes.
        // Cold CIM startup can consume the entire 12 s lookup budget on hosted Windows.
        'const utf8Ctrl = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);(Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}").CommandLine`], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();',
        'const actual = processCommandLine(process.pid);',
        'const lockDir = path.join(home, "hosts", "codex");',
        'fs.mkdirSync(lockDir, { recursive: true });',
        'const lockPath = path.join(lockDir, "guardian.lock");',
        'fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), "utf8");',
        'const lockRes = await inspectCodexGuardianLock(lockPath, [home]);',
        'console.log(JSON.stringify({ actual, roundtrip: actual.includes(process.argv[1]), managed: isCodexManagedProcess({ commandLine: actual, name: "node.exe" }, [home], { platform: "win32" }), lock: lockRes.status, reason: lockRes.reason, utf8Control: isCodexManagedProcess({ commandLine: utf8Ctrl, name: "node.exe" }, [home], { platform: "win32" }) }));',
      ].join("\n");
      await fs.writeFile(scriptPath, selfCheckCode, "utf8");
      const stdout = execFileSync(process.execPath, [scriptPath, caseHome], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 60_000,
      }).trim();
      const result = JSON.parse(stdout);
      assert.equal(result.roundtrip, true, `${item.label}: commandLine roundtrip failed (${result.actual})`);
      assert.equal(result.managed, true, `${item.label}: must be recognized as managed`);
      assert.equal(result.lock, "owned", `${item.label}: live self lock must be owned`);
      assert.equal(result.reason, "guardian-alive", `${item.label}: reason mismatch`);
      assert.equal(result.utf8Control, true, `${item.label}: explicit UTF-8 control must be managed`);
    }
  }
});

test("A01 audit fixes: upgrade.lock never double-acquires or displaces live lease under multi-way stale-lock contention", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-upglock-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lockPath = path.join(root, "hosts", "codex", "upgrade.lock");
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  await fs.writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: "stale-nonce", startedAt: "2020-01-01T00:00:00.000Z" }),
    "utf8",
  );
  const oldTime = new Date(Date.now() - 120_000);
  await fs.utimes(lockPath, oldTime, oldTime);

  // 10 concurrent contenders racing to reclaim the same stale upgrade.lock:
  // strictly at most ONE acquires the lease, and the winning lease stays intact on disk.
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      acquireUpgradeLock(lockPath, {
        now: () => Date.now(),
        pidAlive: (pid) => pid !== 999999,
        staleMs: 30_000,
      }),
    ),
  );
  const winners = results.filter(Boolean);
  assert.equal(winners.length, 1, `expected exactly 1 upgrade lock winner, got ${winners.length}`);
  const onDisk = JSON.parse(await fs.readFile(lockPath, "utf8"));
  assert.equal(onDisk.nonce, winners[0].nonce, "winning live lease must remain untouched on disk");

  // While winner holds the lock, another contender cannot acquire or move it.
  const whileHeld = await acquireUpgradeLock(lockPath, {
    now: () => Date.now(),
    pidAlive: () => true,
    staleMs: 30_000,
  });
  assert.equal(whileHeld, null);
  await winners[0].release();
  assert.equal(fsSync.existsSync(lockPath), false, "release removes owned lock cleanly");
});

test("A01 audit fixes: Linux btime epoch conversion, literal single quotes, unrelated U+FFFD isolation, BEAUTICODE_NODE_PATH, and serialized runtime activation", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-edge-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 1. Linux /proc/stat btime + /proc/<pid>/stat field 22 converts to epoch ms (not raw ticks).
  const btimeSec = 1_700_000_000;
  const startTicks = 123_450; // 1234.5s after boot
  const procStat = `cpu 1 2 3\nbtime ${btimeSec}\nprocesses 42\n`;
  const pidStat = `4242 (node (helper)) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTicks} 0 0`;
  assert.equal(parseLinuxProcessCreatedAtMs(pidStat, procStat), btimeSec * 1_000 + 1_234_500);

  // 2. Literal apostrophe in unquoted Linux path (e.g. XDG_DATA_HOME=/tmp/O'Brien) stays intact.
  const obrienHome = "/tmp/O'Brien/beautiCode/codex-plugin";
  const obrienCmd = `/usr/bin/node ${obrienHome}/versions/v-1/codex-watchdog.mjs`;
  const tokens = tokenizeCommandLine(obrienCmd);
  assert.equal(tokens[1]?.value, `${obrienHome}/versions/v-1/codex-watchdog.mjs`);
  assert.equal(
    isCodexGuardianCommand(obrienCmd, [obrienHome], { platform: "linux" }),
    true,
    "unquoted path containing apostrophe must remain recognized as managed guardian",
  );

  // 3. Unrelated process with U+FFFD in data arguments must NOT block Codex stop/handoff,
  //    while a garbled script path that could be Codex MUST still fail closed.
  const winHome = "C:\\Users\\Alice\\AppData\\Local\\beautiCode\\codex-plugin";
  let pass = 0;
  const kills = [];
  const resWithUnrelatedFffd = await stopInstalledCodexGuardiansVerified(winHome, winHome, {
    platform: "win32",
    timeoutMs: 1_000,
    pollIntervalMs: 5,
    listProcesses: () => {
      pass += 1;
      return pass === 1
        ? [
            {
              ProcessId: 901,
              Name: "node.exe",
              ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
              CommandLine: 'node.exe C:\\dev\\unrelated\\server.js --label="bad\uFFFDtext"',
              CreatedAtMs: 1_700_000_000_000,
            },
            {
              ProcessId: 902,
              Name: "node.exe",
              ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
              CommandLine: `node.exe "${winHome}\\codex-watchdog.mjs"`,
              CreatedAtMs: 1_700_000_001_000,
            },
          ]
        : [
            {
              ProcessId: 901,
              Name: "node.exe",
              ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
              CommandLine: 'node.exe C:\\dev\\unrelated\\server.js --label="bad\uFFFDtext"',
              CreatedAtMs: 1_700_000_000_000,
            },
          ];
    },
    killProcess: (pid) => { kills.push(pid); },
  });
  assert.equal(resWithUnrelatedFffd.status, "stopped");
  assert.deepEqual(kills, [902]);

  const resWithGarbledScript = await stopInstalledCodexGuardiansVerified(winHome, winHome, {
    platform: "win32",
    timeoutMs: 200,
    listProcesses: () => [{
      ProcessId: 903,
      Name: "node.exe",
      ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
      CommandLine: 'node.exe "C:\\Users\\\uFFFD\\beautiCode\\codex-plugin\\codex-watchdog.mjs"',
      CreatedAtMs: 1_700_000_002_000,
    }],
    killProcess: () => { throw new Error("must not kill garbled candidate"); },
  });
  assert.equal(resWithGarbledScript.status, "uncertain");

  // 4. Custom-named Node binary from BEAUTICODE_NODE_PATH is recognized, while unrelated tools stay rejected.
  const customEnv = { BEAUTICODE_NODE_PATH: "C:\\custom\\my-runtime.exe" };
  assert.equal(
    isCodexGuardianCommand(
      `"C:\\custom\\my-runtime.exe" "${winHome}\\codex-watchdog.mjs"`,
      [winHome],
      { platform: "win32", env: customEnv },
    ),
    true,
  );
  assert.equal(
    isCodexGuardianCommand(
      `"C:\\Program Files\\VSCode\\code.exe" "${winHome}\\codex-watchdog.mjs"`,
      [winHome],
      { platform: "win32", env: customEnv },
    ),
    false,
  );
  assert.match(buildWindowsGuardianProcessRowsScript(["my-runtime.exe"]), /my-runtime/);

  // 5. Rejected concurrent handoff does NOT invoke activateRuntime (protects current.json).
  const codexDir = path.join(root, "hosts", "codex");
  await fs.mkdir(codexDir, { recursive: true });
  const guardianLock = path.join(codexDir, "guardian.lock");
  const upgradeLock = path.join(codexDir, "upgrade.lock");
  await fs.writeFile(
    upgradeLock,
    JSON.stringify({ pid: process.pid, nonce: "active-upgrade", startedAt: new Date().toISOString() }),
    "utf8",
  );
  let activateCalls = 0;
  let startCalls = 0;
  const blocked = await handoffCodexGuardian({
    helperHome: path.join(root, "codex-plugin"),
    guardianLock,
    upgradeLock,
    platform: "linux",
    listProcesses: () => [],
    activateRuntime: () => { activateCalls += 1; },
    startGuardian: () => { startCalls += 1; },
  });
  assert.equal(blocked.started, false);
  assert.equal(blocked.reason, "upgrade-in-progress");
  assert.equal(activateCalls, 0);
  assert.equal(startCalls, 0);

  // 6. Linux cli.js --remove checks stopManagedGuardians status instead of ignoring failure.
  const cliSource = await fs.readFile(
    new URL("../../../integrations/codex-desktop/cli.js", import.meta.url),
    "utf8",
  );
  assert.match(cliSource, /const stopped = await stopManagedGuardians\(home\);\s*if \(stopped\.status !== "stopped"\)/);
});

test("injector lock recovery preserves the live helper's Linux argv without display-string round trips", async(t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-argv-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const helperHome = path.join(dir, 'Design "A" Team');
  const file = path.join(dir, "hosts", "codex", "injector.lock");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const raw = lock(530);
  await fs.writeFile(file, raw);
  const argv = ["/usr/bin/node", path.join(helperHome, "watch-host.mjs")];
  const commandLine = argv.map((item) => /\s/.test(item) ? '"' + item + '"' : item).join(" ");
  assert.equal(await recoverStaleCodexLock(file, helperHome, {
    pidAlive: () => true, platform: "linux",
    inspectProcess: async () => ({ found: true, executablePath: argv[0], commandLine, argv }),
  }), false);
  assert.equal(await fs.readFile(file, "utf8"), raw);
});

test("denied or unverified guardian stops are not reported as successful", async () => {
  const home = "C:\\Installed\\codex-plugin";
  const row = { ProcessId: 3030, Name: "node.exe", CommandLine: 'node "' + home + '\\codex-watchdog.mjs"', CreatedAtMs: 9000 };
  for (const outcome of ["failed", "identity-mismatch", "not-found", "unverified"]) {
    const opts = { platform: "win32", timeoutMs: 0, listProcesses: () => [row], killProcess: () => ({status: outcome}) };
    assert.deepEqual((await stopInstalledCodexGuardiansVerified(home, home, opts)).stoppedPids, [], outcome);
    assert.equal(stopInstalledCodexGuardians(home, home, opts), 0, outcome);
  }
});
test("CIM return code 2 denotes access denied; only code 0 confirms a stop", () => {
  const script = buildWindowsVerifiedTerminateScript({pid: 2, createdAtMs: 9000, commandLine: "fixture"});
  assert.match(script, /\$r\.ReturnValue -eq 0\)\{'terminated'\}/);
  assert.doesNotMatch(script, /ReturnValue -eq 2/);
});
