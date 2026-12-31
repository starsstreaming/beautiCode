import test from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { defaultInspectProcess, inspectCodexGuardianLock } from "../../../integrations/codex-desktop/guardian-lock.mjs";
import { buildWindowsGuardianProcessRowsScript, stopInstalledCodexGuardiansVerified } from "../../../integrations/codex-desktop/guardian-process.mjs";
import { handoffCodexGuardian } from "../../../integrations/codex-desktop/guardian-handoff.mjs";

function mockCim(t, output) {
  const original = cp.execFileSync;
  cp.execFileSync = () => output;
  syncBuiltinESMExports();
  t.after(() => { cp.execFileSync = original; syncBuiltinESMExports(); });
}

test("custom Unicode interpreter names are literal PowerShell regex alternatives", () => {
  const script = buildWindowsGuardianProcessRowsScript(["Node 中文.exe", "O'Brien (1).exe"]);
  assert.ok(script.includes("Node 中文"));
  assert.ok(script.includes("O''Brien \\(1\\)"));
});

test("blank CIM enumeration cannot authorize a guardian start", async t => {
  mockCim(t, "  ");
  const result = await stopInstalledCodexGuardiansVerified("C:/bc", "C:/bc", {
    platform: "win32", inspectOnly: true, timeoutMs: 0,
  });
  assert.equal(result.status, "uncertain");
});

for (const [output, status] of [
  ["", "uncertain"], ["  \r\n", "uncertain"], ['{"ProcessId":', "uncertain"],
  ["invalid", "uncertain"], ["null", "stale"], ["live", "owned"],
]) {
  test("guardian lease and handoff with CIM " + JSON.stringify(output), async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-lease-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dir = path.join(home, "hosts", "codex");
    await fs.mkdir(dir, { recursive: true });
    const guardianLock = path.join(dir, "guardian.lock");
    const raw = JSON.stringify({ pid: 5001, nonce: "11111111-1111-1111-1111-111111111111", startedAt: new Date().toISOString() });
    await fs.writeFile(guardianLock, raw);
    mockCim(t, output === "live" ? JSON.stringify({
      ProcessId: 5001, ExecutablePath: "node.exe", CreatedAtMs: Date.now() - 1000,
      CommandLine: 'node "' + path.join(home, "codex-watchdog.mjs") + '"',
    }) : output);
    const probes = { platform: "win32", pidAlive: () => true, inspectProcess: pid => defaultInspectProcess(pid, "win32") };
    assert.equal((await inspectCodexGuardianLock(guardianLock, [home], probes)).status, status);
    let starts = 0;
    const result = await handoffCodexGuardian({
      ...probes, guardianLock, helperHome: home, upgradeLock: path.join(dir, "upgrade.lock"),
      namespaceLock: path.join(dir, "injector.lock"), listProcesses: () => [],
      killProcess: () => assert.fail("unexpected stop"), startGuardian: () => { starts++; },
    });
    assert.equal(starts, Number(status === "stale"));
    assert.equal(result.started, status === "stale");
    if (status !== "stale") assert.equal(await fs.readFile(guardianLock, "utf8"), raw);
  });
}
