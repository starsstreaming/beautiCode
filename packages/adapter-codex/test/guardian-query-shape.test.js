import test from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { defaultInspectProcess } from "../../../integrations/codex-desktop/guardian-lock.mjs";
import { stopInstalledCodexGuardiansVerified, stopManagedGuardians } from "../../../integrations/codex-desktop/guardian-process.mjs";

for (const cmd of ["   ", { truncated: true }, ["node.exe"]]) {
  test("malformed command text does not prove a guardian is gone: " + JSON.stringify(cmd), async t => {
    const original = cp.execFileSync;
    const owner = { ProcessId: 711, ExecutablePath: "node.exe", CommandLine: cmd, CreatedAtMs: 100 };
    cp.execFileSync = () => JSON.stringify(owner);
    syncBuiltinESMExports();
    t.after(() => { cp.execFileSync = original; syncBuiltinESMExports(); });
    assert.throws(() => defaultInspectProcess(711, "win32"), /process-output/);
  });
}

test("CIM enumeration with a structurally incomplete row is inconclusive", async t => {
  const original = cp.execFileSync;
  cp.execFileSync = () => JSON.stringify([{ ProcessId: 711 }]);
  syncBuiltinESMExports();
  t.after(() => { cp.execFileSync = original; syncBuiltinESMExports(); });
  const result = await stopInstalledCodexGuardiansVerified("C:/bc", "C:/bc", {
    platform: "win32", inspectOnly: true, timeoutMs: 0,
  });
  assert.equal(result.status, "uncertain");
});

test("unreadable data arguments on an unrelated Linux interpreter do not block guardian handoff", async () => {
  for (const [exe, status] of [
    ["/usr/bin/python3", "stopped"], ["/usr/bin/node", "uncertain"],
    ["/bin/sh", "uncertain"], ["/opt/custom-node", "uncertain"],
    ["/usr/bin/\uFFFD", "uncertain"], ["", "uncertain"],
  ]) {
    const argv = [exe, "/tmp/\uFFFD.mjs"];
    const result = await stopInstalledCodexGuardiansVerified("/opt/bc", "/opt/bc", {
      platform: "linux", inspectOnly: true, timeoutMs: 0, excludePids: [],
      env: { BEAUTICODE_NODE_PATH: "/opt/custom-node" },
      listProcesses: () => [{ pid: 71, executablePath: exe, commandLine: argv.join(" "), argv, createdAtMs: 1234 }],
    });
    assert.equal(result.status, status, exe);
  }
});

test("removal cannot report success when the process list is blank but a guardian lease survives", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-uninstall-lease-"));
  const home = path.join(root, "codex-plugin");
  const lock = path.join(root, "hosts", "codex", "guardian.lock");
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  const real = cp.execFileSync;
  t.after(async () => {
    Object.defineProperty(process, "platform", original);
    cp.execFileSync = real;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  });
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const pid = process.pid + 1;
  t.mock.method(process, "kill", (number, signal) => {
    assert.equal(number, pid);
    assert.equal(signal, 0);
    return true;
  });
  const row = { ProcessId: pid, Name: "node.exe", ExecutablePath: "", CommandLine: "", CreatedAtMs: 1234 };
  let lookup = "";
  cp.execFileSync = (_exe, args) => {
    if (args.at(-1).includes("Get-CimInstance Win32_Process |")) return JSON.stringify([row]);
    return lookup;
  };
  syncBuiltinESMExports();
  const raw = JSON.stringify({ pid, startedAt: new Date().toISOString(), nonce: "aa".repeat(16) });
  await fs.writeFile(lock, raw);
  assert.equal((await stopManagedGuardians(home, 0)).status, "uncertain");
  lookup = JSON.stringify({ ...row, ExecutablePath: "node.exe", CommandLine: 'node "' + path.join(home, "codex-watchdog.mjs") + '"' });
  assert.equal((await stopManagedGuardians(home, 0)).status, "still-running");
  assert.equal(await fs.readFile(lock, "utf8"), raw);
  await fs.writeFile(lock, "");
  assert.equal((await stopManagedGuardians(home, 0)).status, "uncertain");
  await fs.unlink(lock);
  assert.equal((await stopManagedGuardians(home, 0)).status, "stopped");
});
