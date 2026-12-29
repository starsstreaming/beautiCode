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
  await assert.rejects(runCli(args), /overlay/);
  assert.deepEqual(await fs.readdir(home), ["profiles"]);
  assert.equal(await fs.readFile(path.join(home, "profiles/web/package.json"), "utf8"), "{}");
});
