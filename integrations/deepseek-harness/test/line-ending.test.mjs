import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { packageInsert, removePatch, writePatch } from "../profile-patch.mjs";

for (const eol of ["\r\n", "\n"]) {
  test("overlay repair retains the profile line endings " + JSON.stringify(eol), async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-profile-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const patch = path.join(root, "cordis.patch.yml");
    const original = ["# notes", "---", "  - insert:", "      - id: previous", "... # end", ""].join(eol);
    await fs.writeFile(patch, original);
    await writePatch(patch, packageInsert("beauticode-dsh"));
    const first = await fs.readFile(patch, "utf8");
    await writePatch(patch, packageInsert("beauticode-dsh"));
    assert.equal(await fs.readFile(patch, "utf8"), first);
    assert.ok(first.includes("id: beauticode-bridge"));
    assert.ok(!/[\r\n]/.test(first.split(eol).join("")));
    await removePatch(patch);
    assert.equal(await fs.readFile(patch, "utf8"), original);
  });
}
