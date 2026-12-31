import test from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { defaultInspectProcess, inspectCodexGuardianLock } from "../../../integrations/codex-desktop/guardian-lock.mjs";
import { buildWindowsGuardianProcessRowsScript, stopInstalledCodexGuardiansVerified } from "../../../integrations/codex-desktop/guardian-process.mjs";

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

test("empty Windows process output blocks stale guardian cleanup", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-cim-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "hosts", "codex");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "guardian.lock");
  await fs.writeFile(file, JSON.stringify({ pid: 5001, nonce: "11111111-1111-1111-1111-111111111111", startedAt: new Date().toISOString() }));
  mockCim(t, " ");
  const state = await inspectCodexGuardianLock(file, [root], {
    platform: "win32", pidAlive: () => true, inspectProcess: pid => defaultInspectProcess(pid, "win32"),
  });
  assert.equal(state.status, "uncertain");
});
