import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BackgroundStore, mutateLibrary, migrateLegacyDataRoot } from "../dist/index.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-swap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new BackgroundStore({ root });
  await store.init();
  const dir = path.join(store.paths.savedDir, "old");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "theme.json"), '{"name":"old"}');
  return store;
}

test("a failed staged edit and a quota rejection leave the library intact", async t => {
  const store = await fixture(t);
  const file = dir => path.join(dir, "old", "theme.json");
  await assert.rejects(mutateLibrary(store, async dir => {
    await fs.writeFile(file(dir), "{}");
    throw new Error("ENOSPC");
  }), /ENOSPC/);
  store.maxSavedThemes = 1;
  await assert.rejects(mutateLibrary(store, dir => fs.mkdir(path.join(dir, "extra"))), /limit/);
  assert.equal(await fs.readFile(file(store.paths.savedDir), "utf8"), '{"name":"old"}');
  assert.deepEqual(await fs.readdir(store.paths.stagingDir), []);
  await mutateLibrary(store, dir => fs.writeFile(file(dir), '{"name":"new"}'));
  assert.equal(await fs.readFile(file(store.paths.savedDir), "utf8"), '{"name":"new"}');
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);
  assert.deepEqual(await fs.readdir(store.paths.stagingDir), []);
});

test("arbitrary staged writes cannot corrupt the original media on failure", async t => {
  const store = await fixture(t);
  const poster = dir => path.join(dir, "old", "poster.png");
  await fs.writeFile(poster(store.paths.savedDir), "original");
  await assert.rejects(mutateLibrary(store, async dir => {
    await fs.writeFile(poster(dir), "partial");
    throw new Error("ENOSPC");
  }), /ENOSPC/);
  assert.equal(await fs.readFile(poster(store.paths.savedDir), "utf8"), "original");
});

test("read-only media staging falls back to a private file when links are unsupported", async t => {
  const store = await fixture(t);
  const poster = dir => path.join(dir, "old", "poster.png");
  await fs.writeFile(poster(store.paths.savedDir), "original");
  const link = fs.link;
  let attempts = 0;
  t.mock.method(fs, "link", async (from, to) => {
    if (from !== poster(store.paths.savedDir)) return link(from, to);
    ++attempts;
    throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
  });
  await mutateLibrary(store, async dir => {
    assert.equal(await fs.readFile(poster(dir), "utf8"), "original");
    assert.equal((await fs.stat(poster(dir))).nlink, 1);
  }, { reuseMedia: true });
  assert.equal(attempts, 1);
  assert.deepEqual(await fs.readdir(store.paths.stagingDir), []);
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);
});

test("a failed promotion puts the original back and never publishes a snapshot", async t => {
  const store = await fixture(t);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (path.basename(from) === "next" && to === store.paths.savedDir) throw new Error("EBUSY");
    return rename(from, to);
  });
  await assert.rejects(mutateLibrary(store, dir => fs.rm(path.join(dir, "old"), { recursive: true })), /EBUSY/);
  assert.deepEqual(await fs.readdir(store.paths.savedDir), ["old"]);
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);
  assert.deepEqual(await fs.readdir(store.paths.stagingDir), []);
});

for (const format of ["library", "edit"]) {
  for (const phase of ["prepared","moved","recreated","promoted"]) {
    test(format + " recovery is idempotent after interruption at " + phase, async t => {
      const { paths: { root, savedDir, snapshotsDir } } = await fixture(t);
      const id = format + "-" + randomUUID();
      const next = path.join(root, ".library-pending", id, "next");
      const previous = format === "edit" ? path.join(path.dirname(next), "previous") : path.join(snapshotsDir, id);
      await fs.mkdir(path.join(next, "new"), { recursive: true });
      await assert.rejects(migrateLegacyDataRoot(root, path.join(root, "hosts", "codex")), /Recover/);
      if (phase !== "prepared") await fs.rename(savedDir, previous);
      if (phase === "recreated") await fs.mkdir(savedDir);
      if (phase === "promoted") await fs.rename(next, savedDir);
      await new BackgroundStore({ root }).init();
      await new BackgroundStore({ root }).init();
      assert.deepEqual(await fs.readdir(savedDir), [phase === "promoted" ? "new" : "old"]);
      assert.deepEqual(await fs.readdir(snapshotsDir), phase === "promoted" && format === "library" ? [id] : []);
    });
  }
}

test("an escaped asynchronous continuation cannot reuse a released lease", async t => {
  const store = await fixture(t);
  let start, late;
  await store.withExclusiveMutation(async () => {
    late = new Promise(resolve => { start = resolve; }).then(() => store.withExclusiveMutation(async () => {
      await fs.access(path.join(store.paths.root, "store.lock"));
    }));
  });
  start();
  await late;
});
