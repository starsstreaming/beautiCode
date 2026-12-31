import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildWindowsGuardianProcessRowsScript,
  buildWindowsInspectProcessScript,
  buildWindowsVerifiedTerminateScript,
  handoffCodexGuardian,
  inspectCodexGuardianLock,
  isCodexGuardianCommand,
  isCodexHelperCommand,
  isCodexManagedProcess,
  recoverStaleCodexGuardianLock,
  stopInstalledCodexGuardians,
  stopInstalledCodexGuardiansVerified,
} from "../../../integrations/codex-desktop/lifecycle.mjs";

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
    // The actual test runner can have one of the fixture PIDs on Windows.
    listProcesses: () => [...unrelatedRows, ...managedRows, { ...managedRows[0], ProcessId: 2006 }],
    killProcess: (pid) => { killed.push(pid); },
    excludePids: [2006],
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
