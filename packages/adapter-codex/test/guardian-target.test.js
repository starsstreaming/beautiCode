import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classifyCodexLock, inspectCodexGuardianLock, lockCore, recoverStaleCodexGuardianLock, recoverStaleCodexLock,
} from "../../../integrations/codex-desktop/guardian-lock.mjs";
import { isCodexGuardianCommand } from "../../../integrations/codex-desktop/guardian-command.mjs";
import { stopInstalledCodexGuardiansVerified } from "../../../integrations/codex-desktop/guardian-process.mjs";

const home = "C:\\beautiCode\\codex-plugin";
const script = home + "\\versions\\v-123\\codex-watchdog.mjs";
const env = { BEAUTICODE_NODE_PATH: "C:\\tools\\custom-node.exe" };

test("the configured stable interpreter remains recognizable by its absolute path", () => {
  const interpreter = "C:\\Tools with spaces\\my-runtime.exe";
  const opts = { platform: "win32", env: { BEAUTICODE_STABLE_NODE_PATH: interpreter } };
  const matches = exe => isCodexGuardianCommand('"' + exe + '" "' + script + '"', [home], opts);
  assert.equal(matches(interpreter), true);
  assert.equal(matches("C:\\other\\my-runtime.exe"), false);
  assert.equal(matches("C:\\other\\other.exe"), false);
});

test("a moved custom runtime blocks handoff without becoming a termination target", async () => {
  const old = "C:\\Old Tools\\custom-node.exe";
  const inputs = [
    ["win32", home, env, old, '"' + old + '" "' + script + '"'],
    ["win32", home, env, old, 'custom-node.exe "' + script + '"'],
    ["win32", home, env, "", '"' + old + '" "' + script + '"'],
    ["linux", "/app", { BEAUTICODE_NODE_PATH: "/new/my-runtime" }, "/old/my-runtime",
      "/old/my-runtime --trace-warnings /app/codex-watchdog.mjs",
      ["/old/my-runtime", "--trace-warnings", "/app/codex-watchdog.mjs"]],
  ];
  for (const [platform, root, config, executablePath, commandLine, argv] of inputs) {
    const row = { pid: 331, executablePath, commandLine, argv, createdAtMs: 1200 };
    const signals = [];
    const result = await stopInstalledCodexGuardiansVerified(root, root, {
      platform, env: config, excludePids: [], timeoutMs: 0, listProcesses: () => [row],
      killProcess: pid => { signals.push(pid); },
    });
    assert.deepEqual(signals, []);
    assert.equal(result.status, "uncertain", commandLine);
  }
});

test("interpreter ambiguity is limited to a managed entry point", async () => {
  const exe = "C:\\Old Tools\\custom-node.exe";
  for (const tail of [
    'other.js "' + script + '"', '--eval 1 "' + script + '"',
    '"' + script + '" --quick-launch', '"C:\\outside\\codex-watchdog.mjs"',
  ]) {
    const commandLine = '"' + exe + '" ' + tail;
    const result = await stopInstalledCodexGuardiansVerified(home, home, {
      platform: "win32", env, inspectOnly: true, excludePids: [], timeoutMs: 0,
      listProcesses: () => [{ pid: 331, commandLine, executablePath: exe, createdAtMs: 1200 }],
    });
    assert.equal(result.status, "stopped", tail);
  }
});

test("a conflicting full runtime path at final inspection cancels the stop", async () => {
  const row = { pid: 331, commandLine: 'custom-node.exe "' + script + '"', createdAtMs: 1200 };
  let signals = 0, scans = 0;
  const result = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32", env, excludePids: [], timeoutMs: 0, listProcesses: () => ++scans === 1 ? [row] : [],
    inspectProcess: () => ({ ...row, executablePath: "C:\\Old Tools\\custom-node.exe" }),
    killProcess: () => { signals++; },
  });
  assert.equal(signals, 0);
  assert.equal(result.status, "uncertain");
});

test("quoted and padded custom paths cannot hide a conflicting interpreter", async () => {
  const old = "C:\\Old Tools\\custom-node.exe";
  const configured = env.BEAUTICODE_NODE_PATH;
  for (const [value, executablePath, token] of [
    ['"' + configured + '"', old, '"' + old + '"'],
    ["  " + configured + "  ", old, '"' + old + '"'],
    [configured, '"' + old + '"', "custom-node.exe"],
  ]) {
    const commandLine = token + ' "' + script + '"';
    const signals = [];
    const result = await stopInstalledCodexGuardiansVerified(home, home, {
      platform: "win32", env: { BEAUTICODE_NODE_PATH: value }, excludePids: [], timeoutMs: 0,
      listProcesses: () => [{ pid: 331, executablePath, commandLine, createdAtMs: 1200 }],
      killProcess: pid => { signals.push(pid); },
    });
    assert.deepEqual(signals, []);
    assert.equal(result.status, "uncertain");
  }
});

test("a path with spaces in a Linux command probe uses only the observed executable prefix", async () => {
  const executablePath = "/old tools/custom-node";
  const scriptPath = "/app/codex-watchdog.mjs";
  const probe = (commandLine, argv) => stopInstalledCodexGuardiansVerified("/app", "/app", {
    platform: "linux", env: { BEAUTICODE_STABLE_NODE_PATH: "  /new tools/custom-node  " },
    inspectOnly: true, excludePids: [], timeoutMs: 0,
    listProcesses: () => [{ pid: 331, commandLine, argv, executablePath, createdAtMs: 1200 }],
  });
  const moved = executablePath + " " + scriptPath;
  assert.equal((await probe(moved)).status, "uncertain");
  assert.equal((await probe(moved, [executablePath, "other.js", scriptPath])).status, "stopped");
  assert.equal((await probe(executablePath + " --eval 1 " + scriptPath)).status, "stopped");
  assert.equal((await probe("/other tools/custom-node " + scriptPath)).status, "stopped");
  assert.equal((await probe("/opt/audit.sh " + executablePath + " " + scriptPath)).status, "stopped");
});

test("both locks survive an interpreter move until there is independent evidence of PID reuse", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-runtime-moved-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ns = path.join(dir, "hosts", "codex");
  await fs.mkdir(ns, { recursive: true });
  const now = Date.now();
  const raw = JSON.stringify({ pid: 331, startedAt: new Date(now).toISOString() });
  const exe = "C:\\Old Tools\\custom-node.exe";
  for (const name of ["guardian", "injector"]) {
    const file = path.join(ns, name + ".lock");
    await fs.writeFile(file, raw);
    const target = name === "guardian" ? script : home + "\\watch-host.mjs";
    const commandLine = '"' + exe + '" "' + target + '"';
    const probe = createdAtMs => ({
      platform: "win32", env, pidAlive: () => true, commandLine, executablePath: exe,
      helperHome: home, createdAtMs, inspectProcess: () => ({ commandLine, executablePath: exe, createdAtMs }),
    });
    const status = async at => name === "guardian"
      ? (await inspectCodexGuardianLock(file, [home], probe(at))).status
      : classifyCodexLock(raw, probe(at)).status;
    assert.equal(await status(now - 300), "uncertain", name);
    const recover = name === "guardian" ? recoverStaleCodexGuardianLock : recoverStaleCodexLock;
    assert.equal(await recover(file, home, probe(now - 300)), false);
    assert.equal(await fs.readFile(file, "utf8"), raw);
    assert.equal(await status(now + 20_000), "stale");
  }
});

test("the injector uses the creation time from the same probe as the command", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-probe-generation-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "hosts", "codex", "injector.lock");
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const stamp = Date.now();
  const raw = JSON.stringify({ pid: 20961, startedAt: new Date(stamp).toISOString() });
  await fs.writeFile(lock, raw);
  const probe = {
    platform: "win32", pidAlive: () => true,
    commandLine: () => 'node.exe "' + home + '\\watch-host.mjs"',
  };
  assert.equal(await recoverStaleCodexLock(lock, home, { ...probe, createdAtMs: () => stamp - 5000 }), false);
  const canRemove = typeof (await lockCore()).removeStaleLockIfUnchanged === "function";
  let probes = 0;
  const reclaimed = await recoverStaleCodexLock(lock, home, { ...probe, createdAtMs: () => { probes++; return stamp + 60000; } });
  assert.equal(probes, 1);
  assert.equal(reclaimed, canRemove);
  if (canRemove) await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
  else assert.equal(await fs.readFile(lock, "utf8"), raw);
});

test("a read-only idle check stops at the first sight of a competing launcher", async () => {
  let scans = 0, signals = 0;
  const result = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32", excludePids: [], inspectOnly: true, timeoutMs: 0,
    listProcesses: () => ++scans === 1 ? [{
      ProcessId: 331, Name: "node.exe", CommandLine: 'node "' + script + '"', CreatedAtMs: 1234,
    }] : [],
    killProcess: () => { signals++; },
  });
  assert.equal(result.status, "still-running");
  assert.equal(scans, 1);
  assert.equal(signals, 0);
});

test("a live non-Node interpreter must not inherit an earlier executable path", async () => {
  let reads = 0;
  const signals = [];
  const result = await stopInstalledCodexGuardiansVerified(home, home, {
    platform: "win32", excludePids: [], sleep: async () => {},
    listProcesses: () => ++reads === 1 ? [{
      ProcessId: 331, Name: "node.exe", ExecutablePath: "C:\\bin\\node.exe",
      CommandLine: 'node.exe "' + script + '"', CreatedAtMs: 10000,
    }] : [],
    inspectProcess: () => ({ found: true, commandLine: 'python.exe "' + script + '"', createdAtMs: 10002 }),
    killProcess: pid => { signals.push(pid); },
  });
  assert.equal(result.status, "stopped");
  assert.deepEqual(signals, []);
});

test("non-script invocations cannot become guardians by taking an entry path as data", () => {
  for (const node of ["node.exe", env.BEAUTICODE_NODE_PATH]) {
    const guardian = (flag) => isCodexGuardianCommand('"' + node + '" ' + flag + ' "' + script + '"', [home], { platform: "win32", env });
    assert.equal(guardian("--trace-warnings"), true);
    for (const flag of ['--eval="void 0"', '--print=42', '--eval=1', '--check', '-e 42']) {
      assert.equal(guardian(flag), false, flag);
    }
  }
});

test("a tracked PID without readable command data must not count as a confirmed exit", async () => {
  const row = { ProcessId: 20961, Name: "node.exe", CommandLine: 'node.exe "' + script + '"', CreatedAtMs: 1234 };
  for (const [created, expected] of [[1234, "uncertain"], [null, "uncertain"], [8217, "stopped"]]) {
    let reads = 0, signals = 0, now = 10000;
    const result = await stopInstalledCodexGuardiansVerified(home, home, {
      platform: "win32", excludePids: [], now: () => now, sleep: async ms => { now += ms; },
      listProcesses: () => [++reads === 1 ? row : { ...row, CreatedAtMs: created, CommandLine: "" }],
      killProcess: () => { signals++; return { status: "failed" }; },
    });
    assert.equal(result.status, expected);
    assert.equal(signals, 1);
  }
});
