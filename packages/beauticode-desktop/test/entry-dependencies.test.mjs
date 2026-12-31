import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stageDesktopAggregate } from "../../../scripts/pack-desktop-aggregate.mjs";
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

test("the staged CLI identifies each missing runtime file in isolation", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-runtime-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await stageDesktopAggregate(root, { build: false });
  const cli = await import(pathToFileURL(path.join(root, "src", "index.mjs")));
  const opts = { home: root, env: {}, runtimeRoot: path.join(root, "runtime") };
  for (const [file, affected] of entries) {
    const target = path.join(opts.runtimeRoot, file);
    const moved = target + ".fixture";
    await fs.rename(target, moved);
    try {
      for (const host of cli.HOSTS) {
        assert.deepEqual(cli.getHostStatus(host, opts).missingRuntime, affected.includes(host) ? [file] : [], host);
      }
    } finally { await fs.rename(moved, target); }
  }
});
