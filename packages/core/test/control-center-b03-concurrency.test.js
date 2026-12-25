import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BackgroundStore,
  createControlCenterBackend,
  mutateLibrary,
  hostDataRoot,
} from "../dist/index.js";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function createBarrier() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("B03: independent writer edit rejects with conflict while mutateLibrary holds store.lock (no lost update, no .store.lock)", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-b03-indep-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.LOCALAPPDATA = tmp;
  process.env.XDG_DATA_HOME = tmp;
  t.after(() => {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
  });

  const img = path.join(tmp, "wall.png");
  await fs.writeFile(img, TINY_PNG);

  const codexRoot = hostDataRoot("codex");
  const writer1Store = new BackgroundStore({ root: codexRoot });
  await writer1Store.init();
  await writer1Store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const saved = await writer1Store.saveCurrentTheme("OriginalTitle");
  const metaPath = path.join(codexRoot, "saved", saved.id, "theme.json");
  const beforeMeta = JSON.parse(await fs.readFile(metaPath, "utf8"));

  // Deterministic barrier: Writer 1 enters mutateLibrary staging (holding store.lock) and pauses.
  const enteredStaging = createBarrier();
  const allowCommit = createBarrier();
  const writer1 = mutateLibrary(writer1Store, async (stagedDir) => {
    enteredStaging.resolve();
    await allowCommit.promise;
    // Writer 1 updates favorite in staged copy.
    const p = path.join(stagedDir, saved.id, "theme.json");
    const cur = JSON.parse(await fs.readFile(p, "utf8"));
    cur.favorite = true;
    await fs.writeFile(p, `${JSON.stringify(cur, null, 2)}\n`);
  });

  await enteredStaging.promise;

  // Writer 2 (independent Control Center backend without shared store instance) attempts metadata edit.
  const cc = createControlCenterBackend({
    host: "codex",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
  });
  const concurrentEdit = await cc.handle({
    action: "edit",
    payload: { host: "codex", themeId: saved.id, name: "ShouldConflict", tags: ["race"] },
  });

  // Must NOT falsely succeed while store.lock is held, and must NOT create legacy .store.lock!
  assert.equal(concurrentEdit.ok, false);
  assert.match(String(concurrentEdit.error), /主题库正在执行其他修改/);
  await assert.rejects(() => fs.lstat(path.join(codexRoot, ".store.lock")));

  // Release Writer 1 and verify commit succeeded cleanly.
  allowCommit.resolve();
  await writer1;

  const afterWriter1 = JSON.parse(await fs.readFile(metaPath, "utf8"));
  assert.equal(afterWriter1.name, "OriginalTitle");
  assert.equal(afterWriter1.favorite, true);
  assert.equal(afterWriter1.savedAt, beforeMeta.savedAt);

  // After Writer 1 releases store.lock, Writer 2 retry succeeds and preserves Writer 1's favorite & active binding!
  const retryEdit = await cc.handle({
    action: "edit",
    payload: { host: "codex", themeId: saved.id, name: "RenamedAfterLock", tags: ["风景", "护眼"] },
  });
  assert.equal(retryEdit.ok, true);

  const finalMeta = JSON.parse(await fs.readFile(metaPath, "utf8"));
  assert.equal(finalMeta.name, "RenamedAfterLock");
  assert.equal(finalMeta.favorite, true);
  assert.deepEqual(finalMeta.tags, ["风景", "护眼"]);
  assert.equal(finalMeta.savedAt, beforeMeta.savedAt);
  assert.equal(finalMeta.savedGeneration, beforeMeta.savedGeneration);
  assert.equal(finalMeta.activeUpdatedAt, beforeMeta.activeUpdatedAt);

  // Active manifest & managed media must remain intact and bound.
  const active = await writer1Store.readActiveManifest();
  assert.equal(active.background?.type, "image");
  assert.equal(await writer1Store.isSavedThemeBoundToActive(saved.id), true);
  await assert.rejects(() => fs.lstat(path.join(codexRoot, "store.lock")));
});

test("B03: shared BackgroundStore serializes concurrent rename/favorite/tags and delete without deadlock or lost update", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-b03-shared-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const img = path.join(tmp, "wall.png");
  await fs.writeFile(img, TINY_PNG);
  const storeRoot = path.join(tmp, "store");
  const store = new BackgroundStore({ root: storeRoot });
  await store.init();
  await store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const t1 = await store.saveCurrentTheme("First");
  await store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const t2 = await store.saveCurrentTheme("Second");

  const cc = createControlCenterBackend({
    host: "codex",
    store,
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
  });

  // 1) Concurrent favorite (via mutateLibrary) + rename & tags (via Control Center) on same theme -> both preserved!
  const entered = createBarrier();
  const release = createBarrier();
  const tx1 = mutateLibrary(store, async (stagedDir) => {
    entered.resolve();
    await release.promise;
    const f = path.join(stagedDir, t1.id, "theme.json");
    const cur = JSON.parse(await fs.readFile(f, "utf8"));
    cur.favorite = true;
    await fs.writeFile(f, `${JSON.stringify(cur, null, 2)}\n`);
  });
  await entered.promise;

  const editPromise = cc.handle({
    action: "edit",
    payload: { host: "codex", themeId: t1.id, name: "FirstRenamed", tags: ["夜景"] },
  });
  release.resolve();
  const [, editRes] = await Promise.all([tx1, editPromise]);
  assert.equal(editRes.ok, true);

  const meta1 = JSON.parse(await fs.readFile(path.join(storeRoot, "saved", t1.id, "theme.json"), "utf8"));
  assert.equal(meta1.name, "FirstRenamed");
  assert.equal(meta1.favorite, true);
  assert.deepEqual(meta1.tags, ["夜景"]);

  // 2) Concurrent delete (via mutateLibrary) + edit on t2 -> edit runs after delete and reports not found (no resurrection!).
  const delEntered = createBarrier();
  const delRelease = createBarrier();
  const delTx = mutateLibrary(store, async (stagedDir) => {
    delEntered.resolve();
    await delRelease.promise;
    await fs.rm(path.join(stagedDir, t2.id), { recursive: true, force: true });
  });
  await delEntered.promise;

  const editDeletedPromise = cc.handle({
    action: "edit",
    payload: { host: "codex", themeId: t2.id, name: "Ghost" },
  });
  delRelease.resolve();
  const [, editDeletedRes] = await Promise.all([delTx, editDeletedPromise]);
  assert.equal(editDeletedRes.ok, false);
  assert.match(String(editDeletedRes.error), /未找到需要编辑的主题/);
  await assert.rejects(() => fs.lstat(path.join(storeRoot, "saved", t2.id)));

  // 3) Nested re-entrancy inside store.withExclusiveMutation must NOT deadlock!
  const reentrantRes = await store.withExclusiveMutation(async () => {
    return await cc.handle({
      action: "edit",
      payload: { host: "codex", themeId: t1.id, tags: ["夜景", "重入安全"] },
    });
  });
  assert.equal(reentrantRes.ok, true);
  const meta1After = JSON.parse(await fs.readFile(path.join(storeRoot, "saved", t1.id, "theme.json"), "utf8"));
  assert.deepEqual(meta1After.tags, ["夜景", "重入安全"]);
});

test("B03: exception during edit releases store.lock, leaves no pending journal, and preserves readable store", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-b03-err-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const img = path.join(tmp, "wall.png");
  await fs.writeFile(img, TINY_PNG);
  const storeRoot = path.join(tmp, "store");
  const store = new BackgroundStore({ root: storeRoot });
  await store.init();
  await store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const healthy = await store.saveCurrentTheme("Healthy");
  await store.commitImport({ type: "image", imagePath: img, source: "managed" });
  const broken = await store.saveCurrentTheme("Broken");

  // Corrupt broken theme metadata so edit fails inside lock.
  const brokenMetaFile = path.join(storeRoot, "saved", broken.id, "theme.json");
  await fs.writeFile(brokenMetaFile, "{ broken json");

  const cc = createControlCenterBackend({
    host: "codex",
    store,
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
  });

  const failedEdit = await cc.handle({
    action: "edit",
    payload: { host: "codex", themeId: broken.id, name: "TryFix" },
  });
  assert.equal(failedEdit.ok, false);

  // Lock must be released and no .library-pending left behind.
  await assert.rejects(() => fs.lstat(path.join(storeRoot, "store.lock")));
  await assert.rejects(() => fs.lstat(path.join(storeRoot, ".library-pending")));

  // Restore valid JSON on broken theme and verify healthy theme is completely readable & editable!
  await fs.writeFile(brokenMetaFile, JSON.stringify({ id: broken.id, name: "Broken", savedAt: new Date().toISOString() }));
  const healthyEdit = await cc.handle({
    action: "edit",
    payload: { host: "codex", themeId: healthy.id, favorite: true },
  });
  assert.equal(healthyEdit.ok, true);
  const savedList = await store.listSavedThemes();
  assert.equal(savedList.find((x) => x.id === healthy.id)?.name, "Healthy");
});
