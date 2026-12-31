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
  const patch = path.join(home, "cordis.patch.yml");
  return { home, dest, args, patch };
}

for (const change of ["foreign", "newer", "empty"]) {
  test("DSH staging preserves a late " + change + " target in place", async t => {
    const { dest, args, home } = await fixture(t);
    const copy = fs.cp.bind(fs);
    let id;
    t.mock.method(fs, "cp", async (...params) => {
      await copy(...params);
      await fs.mkdir(dest);
      id = (await fs.stat(dest, { bigint: true })).ino;
      if (change === "foreign") await fs.writeFile(path.join(dest, "notes"), "user");
      if (change === "newer") {
        await fs.writeFile(path.join(dest, "index.mjs"), "new");
        await fs.writeFile(path.join(dest, "package.json"), JSON.stringify({ name: "beauticode-dsh", version: "99.1.1" }));
        await fs.writeFile(path.join(dest, "cordis.patch.yml"), "- insert:\n    - id: beauticode-bridge\n");
      }
    });
    await assert.rejects(runCli(args), /变化|占用|覆盖/);
    assert.ok(id);
    assert.equal((await fs.stat(dest, { bigint: true })).ino, id);
    assert.deepEqual(await fs.readdir(home), ["plugin"]);
    if (change === "newer") assert.equal(await fs.readFile(path.join(dest, "index.mjs"), "utf8"), "new");
    if (change === "foreign") assert.equal(await fs.readFile(path.join(dest, "notes"), "utf8"), "user");
  });
}

for (const change of ["upgraded", "replaced"]) {
  test("DSH staging rechecks a previously owned directory that was " + change, async t => {
    const { home, dest, args, patch } = await fixture(t);
    await runCli(args);
    const before = await fs.readFile(patch, "utf8");
    await fs.writeFile(path.join(dest, "old.txt"), "repair");
    const copy = fs.cp.bind(fs);
    t.mock.method(fs, "cp", async (...params) => {
      await copy(...params);
      if (change === "replaced") {
        await fs.rename(dest, path.join(home, "previous"));
        await fs.mkdir(dest);
      } else {
        await fs.writeFile(path.join(dest, "package.json"), JSON.stringify({ name: "beauticode-dsh", version: "99.1.1" }));
      }
    });
    await assert.rejects(runCli(args), /变化/);
    assert.equal(await fs.readFile(patch, "utf8"), before);
    if (change === "replaced") assert.deepEqual(await fs.readdir(dest), []);
    else assert.equal(JSON.parse(await fs.readFile(path.join(dest, "package.json"), "utf8")).version, "99.1.1");
    assert.ok(!(await fs.readdir(home)).some(n => /beauticode-(stage|backup)/.test(n)));
  });
}

for (const phase of ["backup", "switch", "restore"]) {
  test("Windows directory handoff leaves a late empty directory intact at " + phase,
    { skip: process.platform !== "win32" }, async t => {
      const { dest, args, patch } = await fixture(t);
      await runCli(args);
      const before = await fs.readFile(patch, "utf8");
      await fs.writeFile(path.join(dest, "old.txt"), "old");
      const rename = fs.rename.bind(fs);
      let backup, occupied, id;
      t.mock.method(fs, "rename", async (src, next) => {
        if (src === dest) backup = next;
        const step = src === dest ? "backup" : next === dest ? (src === backup ? "restore" : "switch") : "";
        if (phase === "restore" && step === "switch") throw new Error("switch interrupted");
        if (step === phase && !occupied) {
          occupied = next;
          await fs.mkdir(next);
          id = (await fs.stat(next, { bigint: true })).ino;
        }
        return rename(src, next);
      });
      await assert.rejects(runCli(args), err => phase === "backup" || err.message.includes(backup));
      assert.ok(id);
      assert.equal((await fs.stat(occupied, { bigint: true })).ino, id);
      assert.deepEqual(await fs.readdir(occupied), []);
      assert.equal(await fs.readFile(path.join(phase === "backup" ? dest : backup, "old.txt"), "utf8"), "old");
      assert.equal(await fs.readFile(patch, "utf8"), before);
    });
}
