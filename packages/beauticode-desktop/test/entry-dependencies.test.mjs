import assert from "node:assert/strict";
import test from "node:test";
import { getHostStatus, HOSTS } from "../src/index.mjs";

const entries = [
  ["dsh/bin/beauticode-dsh", ["dsh"]],
  ["codex/xdg-autostart.mjs", ["codex"]],
  ["desktop/scripts/xdg-autostart.mjs", ["cursor", "doubao", "doubaowork"]],
  ...[
    "guardian-process", "owned-file", "windows-owned-env", "workbuddy-guardian",
    "workbuddy-install-transaction", "workbuddy-linux-wiring", "workbuddy-windows-wiring", "xdg-autostart",
  ].map(module => ["workbuddy/scripts/" + module + ".mjs", ["workbuddy"]]),
];

for (const [file, affected] of entries) {
  test("missing " + file + " only invalidates its consumers", () => {
    const exists = p => !p.replaceAll("\\", "/").endsWith("/" + file);
    for (const host of HOSTS) {
      const status = getHostStatus(host, { exists, home: "/isolated", env: {}, readFile: () => "" });
      assert.equal(status.runtimeReady, !affected.includes(host), host);
      assert.deepEqual(status.missingRuntime, affected.includes(host) ? [file] : [], host);
    }
  });
}
