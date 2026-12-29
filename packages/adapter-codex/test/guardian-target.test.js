import assert from "node:assert/strict";
import test from "node:test";
import { isCodexGuardianCommand } from "../../../integrations/codex-desktop/guardian-command.mjs";
import { stopInstalledCodexGuardiansVerified } from "../../../integrations/codex-desktop/guardian-process.mjs";

const home = "C:\\beautiCode\\codex-plugin";
const script = home + "\\versions\\v-123\\codex-watchdog.mjs";
const env = { BEAUTICODE_NODE_PATH: "C:\\tools\\custom-node.exe" };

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
