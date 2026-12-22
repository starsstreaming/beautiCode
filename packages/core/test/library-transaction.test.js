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
  const [backup] = await fs.readdir(store.paths.snapshotsDir);
  assert.equal(await fs.readFile(file(path.join(store.paths.snapshotsDir, backup)), "utf8"), '{"name":"old"}');
});

for (const phase of ["prepared","moved","recreated","promoted"]) {
  test("recovery is idempotent after interruption at " + phase, async t => {
    const { paths: { root, savedDir, snapshotsDir } } = await fixture(t);
    const id = "library-" + randomUUID();
    const next = path.join(root, ".library-pending", id, "next");
    await fs.mkdir(path.join(next, "new"), { recursive: true });
    await assert.rejects(migrateLegacyDataRoot(root, path.join(root, "hosts", "codex")), /Recover/);
    if (phase !== "prepared") await fs.rename(savedDir, path.join(snapshotsDir, id));
    if (phase === "recreated") await fs.mkdir(savedDir);
    if (phase === "promoted") await fs.rename(next, savedDir);
    await new BackgroundStore({ root }).init();
    await new BackgroundStore({ root }).init();
    assert.deepEqual(await fs.readdir(savedDir), [phase === "promoted" ? "new" : "old"]);
  });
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
