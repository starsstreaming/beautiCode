import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../cli.js";

for (const kind of ["legacy link", "legacy dependency"]) {
  test("removing Web preserves a Desktop " + kind + " to the same plugin", async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-shared-profile-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dest = path.join(home, "plugin");
    const args = ["--dsh-home", home, "--plugin-home", dest];
    const web = path.join(home, "profiles", "web");
    const desktop = path.join(home, "profiles", "desktop");
    await fs.mkdir(web, { recursive: true });
    await fs.writeFile(path.join(web, "package.json"), "{}");
    await runCli(args);
    const link = path.join(desktop, "node_modules", "@beauticode", "dsh-plugin");
    await fs.mkdir(path.dirname(link), { recursive: true });
    const pkg = JSON.stringify({ dependencies: kind === "legacy link" ? {} : {
      "@beauticode/dsh-plugin": "link:../../plugin",
    } });
    await fs.writeFile(path.join(desktop, "package.json"), pkg);
    if (kind === "legacy link") await fs.symlink(dest, link, "junction");
    await runCli(["--remove", ...args]);
    assert.equal(await fs.readFile(path.join(desktop, "package.json"), "utf8"), pkg);
    await fs.access(path.join(kind === "legacy link" ? link : dest, "index.mjs"));
    assert.equal(JSON.parse(await fs.readFile(path.join(web, "package.json"), "utf8")).dependencies["beauticode-dsh"], undefined);
    await runCli(["--remove", "--profile", "desktop", ...args]);
    await assert.rejects(fs.stat(dest), { code: "ENOENT" });
  });
}

test("an unrelated sibling config does not freeze a stale bridge path on reinstall", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-config-sibling-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const web = path.join(home, "profiles", "web");
  await fs.mkdir(web, { recursive: true });
  await fs.writeFile(path.join(web, "package.json"), "{}");
  const file = path.join(web, "cordis.patch.yml");
  const other = "    - id: separate-plugin\n      config:\n        tokenFile: /other/config\n";
  await fs.writeFile(file, "- insert:\n" + other + "    - id: beauticode-bridge\n      name: 'file:///gone/index.mjs'\n      inject: [webServer]\n");
  await runCli(["--dsh-home", home, "--plugin-home", path.join(home, "plugin")]);
  const text = await fs.readFile(file, "utf8");
  assert.ok(text.includes(other));
  assert.doesNotMatch(text, /gone/);
  assert.match(text, /name: 'beauticode-dsh'/);
});
