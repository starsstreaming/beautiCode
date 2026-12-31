import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildWindowsGuardianProcessRowsScript,
  handoffCodexGuardian,
  isCodexGuardianCommand,
  parseLinuxProcessCreatedAtMs,
  stopInstalledCodexGuardiansVerified,
  tokenizeCommandLine,
} from "../../../integrations/codex-desktop/lifecycle.mjs";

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
