import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  defaultDataRoot,
  hostDataRoot,
  migrateLegacyDataRoot,
} from "../dist/paths.js";

test(
  "defaultDataRoot ignores empty and relative XDG_DATA_HOME on Linux",
  { skip: process.platform !== "linux" },
  async t => {
    const original = process.env.XDG_DATA_HOME;
    t.after(() => {
      if (original === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = original;
    });

    const fallback = path.join(os.homedir(), ".local", "share", "beautiCode");

    delete process.env.XDG_DATA_HOME;
    assert.equal(defaultDataRoot(), fallback);

    process.env.XDG_DATA_HOME = "";
    assert.equal(defaultDataRoot(), fallback);

    process.env.XDG_DATA_HOME = "relative/xdg";
    assert.equal(defaultDataRoot(), fallback);

    process.env.XDG_DATA_HOME = "/tmp/beauticode-xdg-data";
    assert.equal(defaultDataRoot(), path.join("/tmp/beauticode-xdg-data", "beautiCode"));
  },
);

test("host data roots are namespaced and migrate legacy data by copy only", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-host-paths-"));
  try {
    const legacy = path.join(root, "beautiCode");
    const codex = hostDataRoot("codex", legacy);
    const dsh = hostDataRoot("dsh", legacy);
    assert.equal(codex, path.join(legacy, "hosts", "codex"));
    assert.equal(dsh, path.join(legacy, "hosts", "dsh"));

    await fs.mkdir(path.join(legacy, "saved"), { recursive: true });
    await fs.writeFile(path.join(legacy, "saved", "theme.json"), "legacy", "utf8");
    assert.equal(await migrateLegacyDataRoot(legacy, codex), true);
    assert.equal(await fs.readFile(path.join(codex, "saved", "theme.json"), "utf8"), "legacy");
    assert.equal(await fs.readFile(path.join(legacy, "saved", "theme.json"), "utf8"), "legacy");
    assert.equal(await migrateLegacyDataRoot(legacy, codex), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an already migrated host stays usable while a different legacy library needs recovery", async t => {
  const legacy = await fs.mkdtemp(path.join(os.tmpdir(), "bc-host-pending-"));
  t.after(() => fs.rm(legacy, { recursive: true, force: true }));
  const codex = hostDataRoot("codex", legacy);
  const dsh = hostDataRoot("dsh", legacy);
  await fs.mkdir(path.join(legacy, "saved"));
  await fs.writeFile(path.join(legacy, "saved", "theme.json"), "old");
  assert.equal(await migrateLegacyDataRoot(legacy, codex), true);
  const current = path.join(codex, "saved", "theme.json");
  await fs.writeFile(current, "host-only");
  const pending = path.join(legacy, ".library-pending");
  await fs.mkdir(pending);

  assert.equal(await migrateLegacyDataRoot(legacy, codex), false);
  assert.equal(await fs.readFile(current, "utf8"), "host-only");
  await assert.rejects(migrateLegacyDataRoot(legacy, dsh), /Recover the legacy library/);
  await assert.rejects(fs.stat(dsh), { code: "ENOENT" });
  assert.ok((await fs.stat(pending)).isDirectory());
});

test("legacy migration refuses to copy while an active commit journal marker is present", async t => {
  for (const marker of [".beauticode-commit.json", ".beauticode-commit-in-progress"]) {
    const legacy = await fs.mkdtemp(path.join(os.tmpdir(), "bc-host-commit-"));
    t.after(() => fs.rm(legacy, { recursive: true, force: true }));
    const dsh = hostDataRoot("dsh", legacy);
    await fs.mkdir(path.join(legacy, "saved"));
    await fs.writeFile(path.join(legacy, "saved", "theme.json"), "old");
    await fs.writeFile(path.join(legacy, marker), "{}");
    await assert.rejects(migrateLegacyDataRoot(legacy, dsh), /Recover the legacy library/);
    await assert.rejects(fs.stat(dsh), { code: "ENOENT" });
  }
});

test("only a complete legacy tree can outlive an orphan commit marker", async t => {
  const { BackgroundStore } = await import("../dist/background-store.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-orphan-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await new BackgroundStore({ root }).init();
  const active = path.join(root, "active", "background.json");
  const original = JSON.parse(await fs.readFile(active, "utf8"));
  const marker = path.join(root, ".beauticode-commit-in-progress");
  const journal = path.join(root, ".beauticode-commit.json");
  const migrate = () => migrateLegacyDataRoot(root, hostDataRoot("codex", root));
  await fs.writeFile(marker, "old");
  await fs.utimes(marker, 1, 1);
  await fs.writeFile(journal, "{}");
  await assert.rejects(migrate, /Recover the legacy library/);
  await fs.unlink(journal);
  const read = fs.readFile;
  const denied = t.mock.method(fs, "readFile", async (file, ...args) => {
    if (file === active) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return read(file, ...args);
  });
  await assert.rejects(migrate, { code: "EACCES" });
  denied.mock.restore();
  await fs.writeFile(active, JSON.stringify({ ...original, background: { type: "image", image: "missing.png" } }));
  const stat = fs.lstat;
  const ioFailure = t.mock.method(fs, "lstat", async (file, ...args) => {
    if (file === path.join(root, "active", "missing.png")) throw Object.assign(new Error("disk"), { code: "EIO" });
    return stat(file, ...args);
  });
  await assert.rejects(migrate, { code: "EIO" });
  ioFailure.mock.restore();
  await assert.rejects(migrate, /Recover the legacy library/);
  await fs.writeFile(active, JSON.stringify(original));
  assert.equal(await migrate(), true);
  assert.equal(await fs.readFile(marker, "utf8"), "old");
  assert.equal(await migrate(), false);
});
