import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stageDshPlugin } from "../../../scripts/pack-dsh-plugin.mjs";
import { readPackResult } from "../../../scripts/npm-pack-result.mjs";
import { verifyArtifactManifest } from "../../../scripts/artifact-manifest.mjs";

test("npm-installed DSH CLI installs twice and refuses a modified payload", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-installed-cli-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const stage = path.join(root, "stage");
  const prefix = path.join(root, "local");
  const home = path.join(root, "profile");
  const env = { ...process.env, HOME: root, USERPROFILE: root, DSH_HOME: home,
    LOCALAPPDATA: path.join(root, "Local"), APPDATA: path.join(root, "Roaming") };
  const options = { env, cwd: root, encoding: "utf8", windowsHide: true, timeout: 90000, stdio: "pipe" };
  const npm = process.env.npm_execpath || (process.platform === "win32"
    ? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : null);
  const run = args => execFileSync(npm ? process.execPath : "npm",
    [...(npm ? [npm] : []), ...args, "--ignore-scripts", "--offline", "--no-audit", "--no-fund"], options);
  await stageDshPlugin(stage, { build: false });
  const archive = readPackResult(run(["pack", stage, "--json"]), "beauticode-dsh");
  run(["install", "--prefix", prefix, path.join(root, archive.filename)]);
  const installed = path.join(prefix, "node_modules", "beauticode-dsh");
  const install = dir => execFileSync(process.execPath,
    [path.join(installed, "bin", "beauticode-dsh"), "--dsh-home", dir,
      "--plugin-home", path.join(dir, "plugins", "beauticode-dsh")], options);
  install(home);
  const patch = path.join(home, "cordis.patch.yml");
  const initial = await fs.readFile(patch);
  install(home);
  assert.deepEqual(await fs.readFile(patch), initial);
  assert.deepEqual(await verifyArtifactManifest(installed), await verifyArtifactManifest(stage));
  await fs.appendFile(path.join(installed, "console.js"), "\n// changed\n");
  const other = path.join(root, "fresh");
  assert.throws(() => install(other), error => error.status === 1 && /清单/.test(error.stderr));
  await assert.rejects(fs.stat(path.join(other, "plugins", "beauticode-dsh")), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(patch), initial);
});
