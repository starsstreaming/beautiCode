import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "../cli.js";

for (const bad of ["web", "desktop", "home"]) {
  test("invalid " + bad + " overlay does not partly uninstall another profile", async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-remove-check-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dest = path.join(home, "plugin");
    const files = new Map();
    for (const name of ["web", "desktop", "home"]) {
      const dir = name === "home" ? home : path.join(home, "profiles", name);
      await fs.mkdir(dir, { recursive: true });
      if (name !== "home") {
        files.set(path.join(dir, "package.json"), JSON.stringify({
          dependencies: { "beauticode-dsh": "link:" + dest.replaceAll("\\", "/") },
        }));
      }
      files.set(path.join(dir, "cordis.patch.yml"),
        "# keep\r\n- insert:\r\n    - id: beauticode-bridge\r\n" + (name === bad ? "---\r\n[]\r\n" : ""));
    }
    for (const [file, text] of files) await fs.writeFile(file, text);
    const list = async () => (await fs.readdir(home, { recursive: true })).sort();
    const before = await list();
    await assert.rejects(runCli(["--remove", "--profile", "all", "--dsh-home", home, "--plugin-home", dest]), /one DSH overlay/);
    for (const [file, text] of files) assert.deepEqual(await fs.readFile(file), Buffer.from(text));
    assert.deepEqual(await list(), before);
  });
}
