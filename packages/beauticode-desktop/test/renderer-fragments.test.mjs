import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { stageDesktopAggregate } from "../../../scripts/pack-desktop-aggregate.mjs";

test("the staged CLI detects missing renderer fragments for exactly their consumers", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-renderer-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await stageDesktopAggregate(root, { build: false });
  const cli = await import(pathToFileURL(path.join(root, "src", "index.mjs")));
  const runtimeRoot = path.join(root, "runtime");
  for (const module of ["runtime-style", "runtime-entry", "runtime-panel"]) {
    const file = "desktop/packages/adapter-desktop-cdp/dist/" + module + ".js";
    const target = path.join(runtimeRoot, file);
    await fs.rename(target, target + ".fixture");
    try {
      for (const host of cli.HOSTS) {
        const status = cli.getHostStatus(host, { runtimeRoot, home: root, env: {} });
        const affected = ["cursor", "doubao", "doubaowork"].includes(host);
        assert.deepEqual(status.missingRuntime, affected ? [file] : [], host);
        assert.equal(status.runtimeReady, !affected);
      }
    } finally { await fs.rename(target + ".fixture", target); }
  }
});
