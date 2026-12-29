import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../cli.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-boundary-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

for (const existing of [false, true]) {
  test("coincident DSH and plugin roots fail before any lock or file is created, existing=" + existing, async t => {
    const root = await fixture(t);
    const home = path.join(root, "profile");
    if (existing) await fs.mkdir(home);
    const target = path.join(home, "child", "..");
    const args = ["--dsh-home", home, "--plugin-home", target];
    const before = await fs.readdir(root, { recursive: true });
    await assert.rejects(runCli(args), /--plugin-home.*--dsh-home/);
    assert.deepEqual(await fs.readdir(root, { recursive: true }), before);
  });
}

test("a plugin-like ancestor cannot remove the profile or its sessions", async t => {
  const root = await fixture(t);
  const target = path.join(root, "parent");
  const home = path.join(target, "profile");
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(target, "package.json"), JSON.stringify({ name: "beauticode-dsh", version: "1.0.0" }));
  await fs.writeFile(path.join(target, "index.mjs"), "old");
  await fs.writeFile(path.join(target, "cordis.patch.yml"), "- insert:\n    - id: beauticode-bridge\n");
  const sentinel = path.join(home, "sessions.json");
  await fs.writeFile(sentinel, "untouched");
  for (const action of [["--remove"], []]) {
    await assert.rejects(runCli([...action, "--dsh-home", home, "--plugin-home", target]), /--plugin-home.*--dsh-home/);
    assert.equal(await fs.readFile(sentinel, "utf8"), "untouched");
    assert.deepEqual(await fs.readdir(home), ["sessions.json"]);
  }
});

test("a sibling and the normal plugins subdirectory remain available", async t => {
  const root = await fixture(t);
  const home = path.join(root, "dsh");
  for (const target of [path.join(root, "ds"), path.join(home, "plugins", "beauticode-dsh")]) {
    const args = ["--dsh-home", home, "--plugin-home", target];
    await runCli(args);
    await fs.access(path.join(target, "index.mjs"));
    await runCli(["--remove", ...args]);
    await assert.rejects(fs.stat(target), { code: "ENOENT" });
  }
});
