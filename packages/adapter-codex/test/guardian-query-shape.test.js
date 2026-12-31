import test from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { defaultInspectProcess } from "../../../integrations/codex-desktop/guardian-lock.mjs";
import { stopInstalledCodexGuardiansVerified } from "../../../integrations/codex-desktop/guardian-process.mjs";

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
