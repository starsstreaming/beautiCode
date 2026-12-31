import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as guardian from "../../../scripts/desktop-runner-identity.mjs";
import { canonicalStartupMarker, renderWindowsStartupVbs } from "../../../scripts/portable-runtime.mjs";

function fixture(t, host = "cursor") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc startup "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, APPDATA: path.join(root, "app"), LOCALAPPDATA: path.join(root, "local"),
    TEMP: root, TMP: root, HOME: root, USERPROFILE: root, BEAUTICODE_PACKAGED_RUNTIME: "1" };
  const startup = canonicalStartupMarker(host, env, root);
  const legacy = path.join(env.APPDATA, path.basename(startup));
  const launcher = path.join(env.LOCALAPPDATA, "beautiCode", "runtime", host, "launcher.ps1");
  const pidFile = path.join(env.LOCALAPPDATA, "beauticode", "hosts", host, "runner.pid");
  const args = ["--host", host, "--watchdog", "--pid-file", pidFile];
  const content = renderWindowsStartupVbs({ launcher, args });
  fs.mkdirSync(path.dirname(startup), { recursive: true });
  return { root, startup, legacy, launcher, args, content, env };
}

for (const host of ["cursor", "doubao", "doubaowork"]) {
  test(host + " uninstall preserves unrelated Windows startup scripts", { skip: process.platform !== "win32" }, t => {
    const { startup, legacy, content, env } = fixture(t, host);
    const setup = fileURLToPath(new URL("../../../scripts/desktop-cdp-setup.mjs", import.meta.url));
    const remove = () => spawnSync(process.execPath, [setup, "--host", host, "uninstall"],
      { env, windowsHide: true, timeout: 8000, encoding: "utf8" });
    fs.writeFileSync(startup, "' independent shortcut");
    fs.writeFileSync(legacy, "' user file");
    const blocked = remove();
    assert.equal(fs.existsSync(startup), true);
    assert.equal(fs.readFileSync(startup, "utf8"), "' independent shortcut");
    assert.equal(fs.readFileSync(legacy, "utf8"), "' user file");
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /not owned/);
    fs.writeFileSync(startup, content);
    const removed = remove();
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(fs.existsSync(startup), false);
    assert.equal(fs.readFileSync(legacy, "utf8"), "' user file");
    fs.writeFileSync(legacy, content);
    assert.equal(remove().status, 0);
    assert.equal(fs.existsSync(legacy), false);
  });
}

test("Windows setup rejects a foreign startup file before publishing or launching", t => {
  const f = fixture(t);
  const entry = guardian.createDesktopWindowsStartup(f);
  fs.writeFileSync(f.startup, "' private");
  assert.throws(() => entry.assertAbsentOrOwned(), /not owned/);
  assert.throws(() => entry.install(), /not owned/);
  assert.throws(() => entry.assertOwned(), /not owned/);
  assert.equal(fs.readFileSync(f.startup, "utf8"), "' private");
  fs.unlinkSync(f.startup);
  entry.install();
  entry.install();
  assert.equal(fs.readFileSync(f.startup, "utf8"), f.content);
  entry.assertOwned();
  entry.restore(null);
  assert.equal(fs.existsSync(f.startup), false);
});

test("legacy directories cannot turn a completed startup change into a failed uninstall", t => {
  const f = fixture(t);
  const entry = guardian.createDesktopWindowsStartup(f);
  fs.mkdirSync(f.legacy);
  entry.install();
  entry.removeLegacy();
  entry.removeOwned();
  assert.ok(fs.statSync(f.legacy).isDirectory());
  assert.equal(fs.existsSync(f.startup), false);
});

test("no startup file may be rolled back unless this install published it", t => {
  const f = fixture(t);
  const entry = guardian.createDesktopWindowsStartup(f);
  assert.equal(entry.assertAbsentOrOwned(), null);
  fs.writeFileSync(f.startup, f.content);
  entry.restore(null);
  assert.equal(fs.readFileSync(f.startup, "utf8"), f.content);
});

test("a replacement made during Windows startup cannot be launched or erased by rollback", async t => {
  const f = fixture(t);
  const entry = guardian.createDesktopWindowsStartup(f);
  const pointerPath = path.join(f.root, "current.json");
  const executableRecord = path.join(f.root, "executable.json");
  await assert.rejects(guardian.withDesktopWiringRollback({
    pointerPath, executableRecord, startupVbs: f.startup, restoreStartup: entry.restore,
    run() {
      entry.install();
      fs.writeFileSync(f.startup, "' replacement");
      fs.writeFileSync(pointerPath, "candidate");
      fs.writeFileSync(executableRecord, "new executable");
      entry.assertOwned();
    },
  }));
  assert.equal(fs.readFileSync(f.startup, "utf8"), "' replacement");
  assert.equal(fs.existsSync(executableRecord), false);
  assert.equal(fs.existsSync(pointerPath), false);
});

for (const mode of ["new", "existing", "replaced"]) {
  test("rollback after temp cleanup failure preserves startup ownership: " + mode, t => {
    const f = fixture(t);
    const entry = guardian.createDesktopWindowsStartup(f);
    if (mode === "existing") fs.writeFileSync(f.startup, f.content);
    const before = entry.assertAbsentOrOwned();
    const original = fs.rmSync;
    try {
      fs.rmSync = (file, options) => {
        if (file.startsWith(f.startup + ".tmp-")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        original(file, options);
      };
      if (before === null) assert.throws(() => entry.install(), { code: "EBUSY" });
      else entry.install();
    } finally { fs.rmSync = original; }
    if (mode === "replaced") {
      fs.unlinkSync(f.startup);
      fs.writeFileSync(f.startup, f.content);
    }
    entry.restore(before);
    if (mode === "new") assert.equal(fs.existsSync(f.startup), false);
    else assert.equal(fs.readFileSync(f.startup, "utf8"), f.content);
  });
}
