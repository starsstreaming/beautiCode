import assert from "node:assert/strict";
import test from "node:test";
import { getHostStatus } from "../src/index.mjs";

test("Codex status checks the modules required to inspect the guardian", () => {
  const baseline = getHostStatus("codex", { exists: () => true });
  assert.equal(baseline.runtimeReady, true);
  for (const helper of ["guardian-command", "guardian-process", "guardian-lock"]) {
    const file = "codex/" + helper + ".mjs";
    const status = getHostStatus("codex", { exists: f => !f.replaceAll("\\", "/").endsWith(file) });
    assert.equal(status.runtimeReady, false, file);
    assert.deepEqual(status.missingRuntime, [file]);
  }
});
