import assert from "node:assert/strict";
import test from "node:test";
import { getHostStatus } from "../src/index.mjs";

test("desktop hosts do not report a complete runtime if the shared anchor helper is absent", () => {
  const file = "desktop/packages/adapter-desktop-cdp/dist/anchor.js";
  const options = { exists: f => !f.replaceAll("\\", "/").endsWith(file) };
  for (const host of ["cursor", "doubao", "doubaowork"]) {
    const status = getHostStatus(host, options);
    assert.equal(status.runtimeReady, false);
    assert.deepEqual(status.missingRuntime, [file]);
  }
});
