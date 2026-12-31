import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { inspectDshInstallation } from "../../../packages/beauticode-desktop/src/dsh-installation.mjs";
import { runCli } from "../cli.js";

test("the fallback YAML overlay quotes file URIs in a home containing apostrophes", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc O'Brien's 工作区-"));
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const dest = path.join(home, "plugin");
  const args = ["--dsh-home", home, "--plugin-home", dest];
  const file = path.join(home, "cordis.patch.yml");
  const expected = pathToFileURL(path.join(dest, "index.mjs")).href;
  const state = () => inspectDshInstallation({ home, env: { DSH_HOME: home } }).state;
  await runCli(args);
  const first = await fs.readFile(file, "utf8");
  const scalar = first.match(/^ +name: '((?:[^'\r\n]|'')+)'$/m);
  assert.ok(scalar, "the YAML single-quoted URI must not terminate at an apostrophe");
  assert.equal(scalar[1].replaceAll("''", "'"), expected);
  assert.equal(state(), "plugin-wired");
  await runCli(args);
  assert.equal(state(), "plugin-wired");
  assert.equal(await fs.readFile(file, "utf8"), first);
  await runCli(["--remove", ...args]);
  assert.equal(state(), "not-installed");
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /beauticode-bridge/);
});

test("a quoted URI can have an inline comment, but a nested config name is not bridge wiring", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc O'Brien-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dest = path.join(home, "plugin");
  await runCli(["--dsh-home", home, "--plugin-home", dest]);
  const file = path.join(home, "cordis.patch.yml");
  const raw = await fs.readFile(file, "utf8");
  const state = () => inspectDshInstallation({ home, env: { DSH_HOME: home } }).installed;
  await fs.writeFile(file, raw.replace(/name: [^\r\n]+/, "$& # retained by editor"));
  const commented = state();
  await fs.writeFile(file, raw.replace("      name:", "      config:\n        name:"));
  assert.deepEqual([commented, state()], [true, false]);
});
