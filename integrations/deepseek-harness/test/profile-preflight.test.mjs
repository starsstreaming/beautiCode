import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../cli.js";

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-stage-"));
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const dest = path.join(home, "plugin");
  const args = ["--dsh-home", home, "--plugin-home", dest];
  return { home, args };
}

test("a bad desktop overlay cannot partially install the web profile", async t => {
  const { home, args } = await fixture(t);
  for (const profile of ["web", "desktop"]) {
    const dir = path.join(home, "profiles", profile);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), "{}");
    await fs.writeFile(path.join(dir, "cordis.patch.yml"), profile === "desktop" ? "[{id: custom}]\n" : "[]\n");
  }
  await assert.rejects(runCli([...args, "--profile", "all"]), /overlay/);
  assert.deepEqual(await fs.readdir(home), ["profiles"]);
  for (const name of ["web", "desktop"]) {
    const dir = path.join(home, "profiles", name);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["cordis.patch.yml", "package.json"]);
    assert.equal(await fs.readFile(path.join(dir, "package.json"), "utf8"), "{}");
    assert.equal(await fs.readFile(path.join(dir, "cordis.patch.yml"), "utf8"), name === "web" ? "[]\n" : "[{id: custom}]\n");
  }
  assert.equal(await fs.readFile(path.join(home, "profiles/web/package.json"), "utf8"), "{}");
});

test("default Web install ignores an unsupported Desktop overlay", async t => {
  const { home, args } = await fixture(t);
  for (const name of ["web", "desktop"]) {
    const dir = path.join(home, "profiles", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), "{}");
    await fs.writeFile(path.join(dir, "cordis.patch.yml"), name === "web" ? "[]\n" : "[{id: existing}]\n");
  }
  await runCli(args);
  const desktop = path.join(home, "profiles", "desktop");
  assert.equal(await fs.readFile(path.join(desktop, "cordis.patch.yml"), "utf8"), "[{id: existing}]\n");
  assert.equal(await fs.readFile(path.join(desktop, "package.json"), "utf8"), "{}");
  assert.deepEqual((await fs.readdir(desktop)).sort(), ["cordis.patch.yml", "package.json"]);
  assert.match(await fs.readFile(path.join(home, "profiles/web/cordis.patch.yml"), "utf8"), /beauticode-bridge/);
});
