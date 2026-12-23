import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openLibrary } from "../src/theme-library.mjs";

const cli = fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url));
test("CLI requires explicit media and write consent and copies only selected themes between host roots", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc cli-"));
  t.after(() => fs.rm(temp, { force: true, recursive: true }));
  const env = { ...process.env, USERPROFILE: temp, HOME: temp, LOCALAPPDATA: temp, XDG_DATA_HOME: temp,
    BEAUTICODE_DATA_ROOT: path.join(temp, "beautiCode") };
  const root = path.join(temp, "beautiCode", "hosts", "codex");
  const store = openLibrary("codex", root);
  const file = path.join(temp, "example.png");
  await fs.writeFile(file, Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex"));
  await store.commitImport({ type: "image", source: "local", imagePath: file });
  const { id } = await store.saveCurrentTheme("one");
  const invoke = (...args) => JSON.parse(execFileSync(process.execPath, [cli, "themes", ...args], {
    cwd: temp, env, windowsHide: true, encoding: "utf8", stdio: "pipe",
  }));
  const config = path.join(temp, "config");
  const archive = path.join(temp, "media");
  assert.equal(invoke("export", "--directory", config).media, false);
  assert.deepEqual(await fs.readdir(config), ["config.json"]);
  assert.throws(() => invoke("delete", "--id", id));
  assert.throws(() => invoke("delete", "--host", "dsh", "--host", "codex", "--id", id, "--confirm"));
  assert.throws(() => invoke("copy", "--id", id, "--to", "dsh", "--confirm"));
  const copy = ["copy", "--id", id, "--to", "dsh", "--media"];
  assert.equal(invoke(...copy).preview, true);
  const dest = path.join(temp, "beautiCode", "hosts", "dsh");
  await assert.rejects(fs.stat(dest), { code: "ENOENT" });
  assert.equal(invoke(...copy, "--confirm").imported, 1);
  assert.equal(invoke(...copy, "--confirm").skipped, 1);
  assert.equal(invoke("export", "--id", id, "--directory", archive, "--media").exported, 1);
  invoke("edit", "--id", id, "--name", "changed", "--confirm");
  assert.throws(() => invoke("edit", "--id", "", "--name", "x", "--confirm"));
  assert.throws(() => invoke("export", "--directory", path.dirname(root)));
  assert.throws(() => invoke("import", "--directory", config, "--mode", "keep"));
  assert.throws(() => invoke("import", "--directory", config, "--confirm"));
  invoke("import", "--directory", config, "--mode", "replace", "--confirm");
  assert.equal((await store.listSavedThemes())[0].name, "one");
  assert.equal(invoke("delete", "--id", id, "--confirm").themes.filter(t => !t.builtin).length, 0);
  assert.equal(invoke("import", "--directory", archive, "--confirm").imported, 1);
  assert.equal((await store.loadSavedTheme(id)).input.source, "managed");
  assert.equal((await openLibrary("dsh", dest).listSavedThemes())[0].name, "one");
});
