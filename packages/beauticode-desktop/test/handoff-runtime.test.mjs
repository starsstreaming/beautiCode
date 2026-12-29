import assert from "node:assert/strict";
import test from "node:test";
import { getHostStatus } from "../src/index.mjs";

test("Codex status checks both platform imports used by the upgrade entry point", () => {
  const baseline = getHostStatus("codex", { exists: () => true });
  assert.equal(baseline.runtimeReady, true);
  for (const helper of ["guardian-handoff", "windows-upgrade", "linux-upgrade"]) {
    const file = "codex/" + helper + ".mjs";
    const status = getHostStatus("codex", { exists: f => !f.replaceAll("\\", "/").endsWith(file) });
    assert.equal(status.runtimeReady, false, file);
    assert.deepEqual(status.missingRuntime, [file]);
  }
});
