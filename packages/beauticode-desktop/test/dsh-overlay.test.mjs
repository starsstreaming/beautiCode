import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const plugin = process.env.BEAUTICODE_TEST_PLUGIN_DIR
  ? pathToFileURL(path.resolve(process.env.BEAUTICODE_TEST_PLUGIN_DIR) + path.sep)
  : new URL("../../../integrations/deepseek-harness/", import.meta.url);
const { writePatch, removePatch, packageInsert, hasBridge } =
  await import(new URL("profile-patch.mjs", plugin));

for (const [label, original, notes] of [
  ["header", "# 我的备注\n[]\n", ["# 我的备注"]],
  ["inline", "[] # 用户说明\n", ["# 用户说明"]],
  ["indent and CRLF", "# keep\r\n  [] # seed\r\n", ["# keep", "# seed"]],
  ["spaced list", "# 用户\n[ ] # 留空\n", ["# 用户", "# 留空"]],
  ["multiline empty sequence", "[ # before\n  # inside\n] # after\n", ["# before", "# inside", "# after"]],
  ["byte order mark", "\uFEFF[ ] # note\n", ["# note"]],
  ["standalone notes", "# user notes only\n", ["# user notes only"]],
  ["directives", "---\n# after marker\n[ ] # empty\n...\n", ["# after marker", "# empty"]],
  ["other rows", "# keep\n- id: another\n  disabled: true\n", ["# keep", "id: another", "disabled: true"]],
]) {
  test("DSH preserves overlay content across install, retry and removal · " + label, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-overlay-"));
    const file = path.join(root, "cordis.patch.yml");
    t.after(async () => { await fs.unlink(file); await fs.rmdir(root); });
    await fs.writeFile(file, original);
    for (let i = 0; i < 2; i++) {
      await writePatch(file, packageInsert("beauticode-dsh"));
      const wired = await fs.readFile(file, "utf8");
      assert.equal((wired.match(/id: beauticode-bridge/g) || []).length, 1);
      assert.doesNotMatch(wired, /^\s*\[\s*\]/m);
      assert.doesNotMatch(wired, /^\s*\[/m);
      for (const note of notes) assert.ok(wired.includes(note), "missing " + note);
    }
    assert.equal(await removePatch(file), true);
    assert.equal(await removePatch(file), false);
    const removed = await fs.readFile(file, "utf8");
    assert.equal(hasBridge(removed), false);
    for (const note of notes) assert.ok(removed.includes(note), "lost " + note);
    if (label !== "other rows") assert.match(removed, /^\s*\[\]\s*$/m);
  });
}

for (const broken of ["web", "desktop"]) test("DSH rejects an invalid " + broken + " overlay before creating a plugin directory", async t => {
  const { runCli } = await import(new URL("cli.js", plugin));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dual-profile-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const original = new Map([["cordis.patch.yml", "# global\n[]\n"]]);
  for (const name of ["web", "desktop"]) {
    const dir = path.join("profiles", name);
    await fs.mkdir(path.join(home, dir), { recursive: true });
    original.set(path.join(dir, "package.json"), '{ "private": true }\r\n');
    original.set(path.join(dir, "cordis.patch.yml"), name === broken ? "[{id: existing}]\r\n" : "[]\n");
  }
  for (const [file, text] of original) await fs.writeFile(path.join(home, file), text);
  const before = (await fs.readdir(home, { recursive: true })).sort();
  await assert.rejects(runCli(["--profile", "all", "--dsh-home", home, "--plugin-home", path.join(home, "plugins", "beauticode-dsh")]), /overlay/);
  assert.deepEqual((await fs.readdir(home, { recursive: true })).sort(), before);
  for (const [file, text] of original) assert.deepEqual(await fs.readFile(path.join(home, file)), Buffer.from(text));
});

test("DSH rejects an unsupported web overlay before copying the plugin or changing the profile", async t => {
  const { runCli } = await import(new URL("cli.js", plugin));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-flow-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const web = path.join(home, "profiles", "web");
  await fs.mkdir(web, { recursive: true });
  await fs.writeFile(path.join(web, "package.json"), "{}");
  await fs.writeFile(path.join(web, "cordis.patch.yml"), "[{id: existing}]\n");
  await assert.rejects(runCli(["--dsh-home", home, "--plugin-home", path.join(home, "owned")]), /overlay/);
  assert.deepEqual(await fs.readdir(home), ["profiles"]);
  assert.equal(await fs.readFile(path.join(web, "package.json"), "utf8"), "{}");
  assert.equal(await fs.readFile(path.join(web, "cordis.patch.yml"), "utf8"), "[{id: existing}]\n");
});
