import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyArtifactManifest } from "../../../scripts/artifact-manifest.mjs";
import { readPackResult } from "../../../scripts/npm-pack-result.mjs";
import { stageDshPlugin } from "../../../scripts/pack-dsh-plugin.mjs";

test("a real npm install of the standalone DSH archive still matches its staged manifest", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc npm dsh "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stage = path.join(root, "stage");
  const prefix = path.join(root, "local");
  await stageDshPlugin(stage, { build: false });
  const npm = process.env.npm_execpath || (process.platform === "win32"
    ? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : null);
  const run = args => execFileSync(npm ? process.execPath : "npm",
    [...(npm ? [npm] : []), ...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 90000 });
  const archive = readPackResult(run(["pack", stage, "--json"]), "beauticode-dsh");
  run(["install", "--prefix", prefix, path.join(root, archive.filename)]);
  const installed = path.join(prefix, "node_modules", "beauticode-dsh");
  const receipt = await verifyArtifactManifest(installed);
  assert.equal(receipt.packageVersion, archive.version);
  assert.deepEqual(receipt, await verifyArtifactManifest(stage));
  assert.match(await fs.readFile(path.join(installed, "bin", "beauticode-dsh"), "utf8"),
    /^#!\/usr\/bin\/env node\n/);
});
