import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../cli.js";

for (const selected of ["web", "desktop"]) {
  test("install, reinstall and remove touch only " + selected, async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-scope-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const other = selected === "web" ? "desktop" : "web";
    const dir = name => path.join(home, "profiles", name);
    const dest = path.join(home, "plugin");
    const outside = path.join(home, "separate");
    await fs.mkdir(outside);
    const patch = "- insert:\n    - id: beauticode-bridge\n      name: 'beauticode-dsh'\n      inject: [webServer]\n      config:\n        tokenFile: /custom/token\n";
    for (const name of [selected, other]) {
      await fs.mkdir(path.join(dir(name), "node_modules"), { recursive: true });
      await fs.writeFile(path.join(dir(name), "package.json"), name === other ? '{"dependencies":{"beauticode-dsh":"^1.0.0"}}' : "{}");
      await fs.writeFile(path.join(dir(name), "cordis.patch.yml"), patch);
    }
    const link = path.join(dir(other), "node_modules", "beauticode-dsh");
    await fs.symlink(outside, link, "junction");
    const snapshot = async () => [
      await fs.readFile(path.join(dir(other), "package.json")), await fs.readFile(path.join(dir(other), "cordis.patch.yml")),
      await fs.readlink(link), (await fs.lstat(link, { bigint: true })).ino, await fs.readdir(dir(other)),
    ];
    const before = await snapshot();
    const args = ["--dsh-home", home, "--plugin-home", dest, ...(selected === "web" ? [] : ["--profile", "desktop"])];
    for (const action of [[], [], ["--remove"]]) {
      await runCli([...args, ...action]);
      assert.deepEqual(await snapshot(), before);
      if (!action.length) assert.equal(await fs.readFile(path.join(dir(selected), "cordis.patch.yml"), "utf8"), patch);
    }
  });
}
