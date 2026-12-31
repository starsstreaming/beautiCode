import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { BackgroundStore, mutateLibrary } from "../src/theme-core.mjs";
import { recoverDeleted, listRecoverySnapshots } from "../src/theme-recovery.mjs";
import { legacySnapshot } from "./fixtures/legacy-snapshot.mjs";

const pngA = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const pngB = Buffer.concat([pngA, Buffer.alloc(32, 0x41)]);
const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");

const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-recovery-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new BackgroundStore({ root: path.join(root, "store") });
  let seq = 0;
  async function save(name, { bytes = pngA, type = "image", source = "managed" } = {}) {
    const idx = ++seq;
    const imagePath = path.join(root, `image-${idx}.png`);
    await fs.writeFile(imagePath, bytes);
    if (type === "video") {
      const videoPath = path.join(root, `video-${idx}.mp4`);
      await fs.writeFile(videoPath, mp4);
      await store.commitImport({ type: "video", imagePath, videoPath, source });
      return { id: (await store.saveCurrentTheme(name)).id, imagePath, videoPath };
    }
    await store.commitImport({ type: "image", imagePath, source });
    return { id: (await store.saveCurrentTheme(name)).id, imagePath };
  }
  return { root, store, save };
}

async function snapshotAfter(store, change) {
  const snapshot = await legacySnapshot(store);
  await mutateLibrary(store, change);
  return snapshot;
}

test("snapshot list ignores unrelated files and redirected entries without losing the healthy theme", async t => {
  const { root, store, save } = await fixture(t);
  const { id } = await save("Available");
  const snapshot = await legacySnapshot(store);
  const dir = path.join(store.paths.snapshotsDir, snapshot);
  await fs.writeFile(path.join(dir, "notes.txt"), "not a theme");
  const other = await fs.mkdtemp(path.join(root, "other-"));
  await fs.symlink(other, path.join(dir, "redirect"), process.platform === "win32" ? "junction" : "dir");
  const rows = await listRecoverySnapshots(store);
  assert.deepEqual(rows.find(row => row.snapshot === snapshot).themes.map(theme => theme.id), [id]);
  await fs.rm(path.join(store.paths.savedDir, id), { recursive: true });
  for (const confirm of [false, true]) {
    const result = await recoverDeleted(store, { snapshot, confirm });
    assert.deepEqual(result.items, [{ id, action: "restore" }]);
    await assert.rejects(recoverDeleted(store, { snapshot, ids: ["redirect"], confirm }));
  }
  assert.equal(await fs.readFile(path.join(dir, "notes.txt"), "utf8"), "not a theme");
  assert.deepEqual(await fs.readdir(other), []);
});

test("all-keep confirmation creates no new snapshot and preserves newer existing items", async t => {
  const { store, save } = await fixture(t);
  const { id: idA } = await save("Original A", { bytes: pngA });
  const { id: idB } = await save("Original B", { bytes: pngB });

  const snapshot = await snapshotAfter(store, async staged => {
    const metaFile = path.join(staged, idA, "theme.json");
    await writeJson(metaFile, { ...(await readJson(metaFile)), name: "Newer A" });
    await fs.writeFile(path.join(staged, idA, "poster.png"), pngB);
    await fs.rm(path.join(staged, idB), { recursive: true });
  });

  const beforeSnapshots = (await fs.readdir(store.paths.snapshotsDir)).sort();
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA] }), {
    preview: true,
    items: [{ id: idA, action: "keep" }],
  });
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA], confirm: true }), {
    preview: false,
    items: [{ id: idA, action: "keep" }],
  });
  assert.deepEqual((await fs.readdir(store.paths.snapshotsDir)).sort(), beforeSnapshots);
  assert.equal((await readJson(path.join(store.paths.savedDir, idA, "theme.json"))).name, "Newer A");
  assert.deepEqual(await fs.readFile(path.join(store.paths.savedDir, idA, "poster.png")), pngB);

  const mixed = await recoverDeleted(store, { snapshot, ids: [idA, idB], confirm: true });
  assert.deepEqual(mixed, {
    preview: false,
    items: [{ id: idA, action: "keep" }, { id: idB, action: "restore" }],
  });
  const afterRestore = (await fs.readdir(store.paths.snapshotsDir)).sort();
  assert.deepEqual(afterRestore, beforeSnapshots);
  assert.equal((await readJson(path.join(store.paths.savedDir, idA, "theme.json"))).name, "Newer A");
  assert.deepEqual(await fs.readFile(path.join(store.paths.savedDir, idA, "poster.png")), pngB);
  assert.equal((await readJson(path.join(store.paths.savedDir, idB, "theme.json"))).name, "Original B");
  assert.deepEqual(await fs.readFile(path.join(store.paths.savedDir, idB, "poster.png")), pngB);

  // Confirming again is now all-keep and must not add another snapshot.
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA, idB], confirm: true }), {
    preview: false,
    items: [{ id: idA, action: "keep" }, { id: idB, action: "keep" }],
  });
  assert.deepEqual((await fs.readdir(store.paths.snapshotsDir)).sort(), afterRestore);
});

test("confirmation re-evaluates under the store lease and never overwrites concurrent newer data", async t => {
  const { store, save } = await fixture(t);
  const { id: idA } = await save("Original A", { bytes: pngA });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, idA), { recursive: true });
  });
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA] }), {
    preview: true,
    items: [{ id: idA, action: "restore" }],
  });

  let releaseLease;
  let markEntered;
  const hold = new Promise(resolve => { releaseLease = resolve; });
  const entered = new Promise(resolve => { markEntered = resolve; });
  let snapshotsBefore;
  const holder = store.withExclusiveMutation(async () => {
    markEntered();
    await hold;
    await fs.cp(path.join(store.paths.snapshotsDir, snapshot, idA), path.join(store.paths.savedDir, idA), { recursive: true });
    const metaPath = path.join(store.paths.savedDir, idA, "theme.json");
    await writeJson(metaPath, { ...(await readJson(metaPath)), name: "Concurrent Newer" });
    await fs.writeFile(path.join(store.paths.savedDir, idA, "poster.png"), pngB);
    snapshotsBefore = (await fs.readdir(store.paths.snapshotsDir)).sort();
  });

  await entered;
  let settled = false;
  const pending = recoverDeleted(store, { snapshot, ids: [idA], confirm: true }).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(settled, false);
  releaseLease();
  await holder;

  assert.deepEqual(await pending, { preview: false, items: [{ id: idA, action: "keep" }] });
  assert.deepEqual((await fs.readdir(store.paths.snapshotsDir)).sort(), snapshotsBefore);
  assert.equal((await readJson(path.join(store.paths.savedDir, idA, "theme.json"))).name, "Concurrent Newer");
  assert.deepEqual(await fs.readFile(path.join(store.paths.savedDir, idA, "poster.png")), pngB);
});

test("preview and confirmation agree on count and managed media byte limits", async t => {
  const { store, save } = await fixture(t);
  const { id: idA } = await save("Existing A", { bytes: pngA });
  const { id: idB } = await save("Deleted B", { bytes: pngB });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, idB), { recursive: true });
  });
  const beforeSnapshots = (await fs.readdir(store.paths.snapshotsDir)).sort();

  // Existing theme already occupies the only theme slot.
  store.maxSavedThemes = 1;
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idB] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idB], confirm: true }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA, idB] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA, idB], confirm: true }));
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA] }), {
    preview: true,
    items: [{ id: idA, action: "keep" }],
  });
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA], confirm: true }), {
    preview: false,
    items: [{ id: idA, action: "keep" }],
  });
  assert.deepEqual((await fs.readdir(store.paths.snapshotsDir)).sort(), beforeSnapshots);

  // Include existing + restored managed media bytes, ignore JSON metadata, skip preserved same id.
  store.maxSavedThemes = 2;
  store.maxSavedBytes = pngA.length + pngB.length - 1;
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA, idB] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA, idB], confirm: true }));
  assert.deepEqual((await fs.readdir(store.paths.snapshotsDir)).sort(), beforeSnapshots);

  store.maxSavedBytes = pngA.length + pngB.length;
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA, idB] }), {
    preview: true,
    items: [{ id: idA, action: "keep" }, { id: idB, action: "restore" }],
  });
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA, idB], confirm: true }), {
    preview: false,
    items: [{ id: idA, action: "keep" }, { id: idB, action: "restore" }],
  });
  assert.equal((await store.listSavedThemes()).length, 2);
  assert.deepEqual(await fs.readFile((await store.loadSavedTheme(idB)).input.imagePath), pngB);
});

test("local-source recovery never reads external files while charging managed video posters", async t => {
  const { store, save } = await fixture(t);
  const img = await save("Local Image", { bytes: pngA, source: "local" });
  const vid = await save("Local Video", { bytes: pngB, type: "video", source: "local" });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, img.id), { recursive: true });
    await fs.rm(path.join(staged, vid.id), { recursive: true });
  });

  // Remove external source files; recovery must not open or stat them.
  const expectedVideoPath = await fs.realpath(vid.videoPath);
  await fs.unlink(img.imagePath);
  await fs.unlink(vid.imagePath);
  await fs.unlink(vid.videoPath);

  store.maxSavedBytes = 0;
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [img.id] }), {
    preview: true,
    items: [{ id: img.id, action: "restore" }],
  });
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [img.id], confirm: true }), {
    preview: false,
    items: [{ id: img.id, action: "restore" }],
  });
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [vid.id] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [vid.id], confirm: true }));

  store.maxSavedBytes = pngB.length;
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [img.id, vid.id] }), {
    preview: true,
    items: [{ id: img.id, action: "keep" }, { id: vid.id, action: "restore" }],
  });
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [img.id, vid.id], confirm: true }), {
    preview: false,
    items: [{ id: img.id, action: "keep" }, { id: vid.id, action: "restore" }],
  });
  const bg = await readJson(path.join(store.paths.savedDir, vid.id, "background.json"));
  assert.equal(bg.background.source.path, expectedVideoPath);
  assert.deepEqual(await fs.readFile(path.join(store.paths.savedDir, vid.id, "poster.png")), pngB);
});

test("snapshots with unreadable, invalid, oversized, or incomplete metadata fail preview and confirmation", async t => {
  const { store, save } = await fixture(t);
  const { id } = await save("Managed", { bytes: pngA });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, id), { recursive: true });
  });
  const dir = path.join(store.paths.snapshotsDir, snapshot, id);
  const originalMeta = await fs.readFile(path.join(dir, "theme.json"));
  const originalManifest = await fs.readFile(path.join(dir, "background.json"));
  const originalPoster = await fs.readFile(path.join(dir, "poster.png"));
  const beforeSnapshots = (await fs.readdir(store.paths.snapshotsDir)).sort();

  const cases = [
    async () => fs.writeFile(path.join(dir, "theme.json"), "{"),
    async () => fs.writeFile(path.join(dir, "theme.json"), "[]"),
    async () => writeJson(path.join(dir, "theme.json"), { id }),
    async () => writeJson(path.join(dir, "theme.json"), { name: "Big", pad: "x".repeat(256 * 1024) }),
    async () => writeJson(path.join(dir, "background.json"), {}),
    async () => {
      const manifest = JSON.parse(originalManifest.toString("utf8"));
      manifest.background.image = "../escape.png";
      await writeJson(path.join(dir, "background.json"), manifest);
    },
    async () => fs.unlink(path.join(dir, "poster.png")),
  ];

  for (const corrupt of cases) {
    await fs.writeFile(path.join(dir, "theme.json"), originalMeta);
    await fs.writeFile(path.join(dir, "background.json"), originalManifest);
    await fs.writeFile(path.join(dir, "poster.png"), originalPoster);
    await corrupt();
    await assert.rejects(recoverDeleted(store, { snapshot, ids: [id] }));
    await assert.rejects(recoverDeleted(store, { snapshot, ids: [id], confirm: true }));
    assert.deepEqual(await fs.readdir(store.paths.savedDir), []);
    assert.deepEqual((await fs.readdir(store.paths.snapshotsDir)).sort(), beforeSnapshots);
  }
});

test("never follows links in snapshots or saved library and rejects duplicate or bundled ids", async t => {
  const { root, store, save } = await fixture(t);
  const { id } = await save("Managed", { bytes: pngA });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, id), { recursive: true });
  });
  const outside = path.join(root, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), "PRIVATE");

  // Linked snapshot directory is ignored in listing and rejected directly.
  const linkedSnapshot = "library-" + randomUUID();
  const linkedSnapshotPath = path.join(store.paths.snapshotsDir, linkedSnapshot);
  await fs.symlink(outside, linkedSnapshotPath, "junction");
  assert.equal((await recoverDeleted(store, {})).some(item => item.snapshot === linkedSnapshot), false);
  await assert.rejects(recoverDeleted(store, { snapshot: linkedSnapshot }));
  await assert.rejects(recoverDeleted(store, { snapshot: linkedSnapshot, confirm: true }));
  await fs.rm(linkedSnapshotPath, { recursive: true, force: true });

  // Linked theme directory inside snapshot is rejected.
  const linkedTheme = path.join(store.paths.snapshotsDir, snapshot, "linked-theme");
  await fs.symlink(outside, linkedTheme, "junction");
  await assert.rejects(recoverDeleted(store, { snapshot, ids: ["linked-theme"] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: ["linked-theme"], confirm: true }));
  await fs.rm(linkedTheme, { recursive: true, force: true });

  // Linked entry inside a snapshot theme directory is rejected.
  const nestedLink = path.join(store.paths.snapshotsDir, snapshot, id, "nested");
  await fs.symlink(outside, nestedLink, "junction");
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id], confirm: true }));
  await fs.rm(nestedLink, { recursive: true, force: true });

  // Linked entry inside savedDir is rejected before mutation.
  const savedLink = path.join(store.paths.savedDir, "linked-saved");
  await fs.symlink(outside, savedLink, "junction");
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id], confirm: true }));
  await fs.rm(savedLink, { recursive: true, force: true });

  // Case-insensitive duplicates and bundled theme ids are rejected.
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id, id.toUpperCase()] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: ["builtin-gallery"] }));
});

test("preview fails closed when savedDir is moved after journal check without creating savedDir", async t => {
  const { root, store, save } = await fixture(t);
  const { id: idA } = await save("Existing A", { bytes: pngA });
  const { id: idB } = await save("Deleted B", { bytes: pngB });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, idB), { recursive: true });
  });

  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA] }), {
    preview: true,
    items: [{ id: idA, action: "keep" }],
  });

  const pendingPath = path.resolve(path.join(store.paths.root, ".library-pending"));
  const movedSaved = path.join(root, "saved-moved-away");
  const originalLstat = fs.lstat;
  let moved = false;
  const lstatMock = mock.method(fs, "lstat", async function (target, ...args) {
    try {
      return await originalLstat.call(fs, target, ...args);
    } finally {
      if (!moved && path.resolve(String(target)) === pendingPath) {
        moved = true;
        await fs.rename(store.paths.savedDir, movedSaved);
      }
    }
  });
  try {
    await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA] }));
    assert.equal(moved, true);
  } finally {
    lstatMock.mock.restore();
  }

  // Preview must stay read-only and never recreate a missing savedDir.
  await assert.rejects(fs.lstat(store.paths.savedDir), { code: "ENOENT" });
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA] }));
  await assert.rejects(fs.lstat(store.paths.savedDir), { code: "ENOENT" });

  await fs.rename(movedSaved, store.paths.savedDir);
  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA] }), {
    preview: true,
    items: [{ id: idA, action: "keep" }],
  });
});

test("preview rejects atomic savedDir swap or pending journal appearing during plan", async t => {
  const { root, store, save } = await fixture(t);
  const { id: idA } = await save("Existing A", { bytes: pngA });
  const { id: idB } = await save("Deleted B", { bytes: pngB });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, idB), { recursive: true });
  });

  const snapshotDir = path.resolve(path.join(store.paths.snapshotsDir, snapshot));
  const snapshotThemeDir = path.resolve(path.join(store.paths.snapshotsDir, snapshot, idA));
  const swappedOut = path.join(root, "saved-swapped-out");
  const replacementSaved = path.join(root, "saved-replacement");
  await fs.mkdir(replacementSaved);

  // Swap savedDir with an empty directory after initial lstat and before inspectSaved.
  const originalLstat = fs.lstat;
  for (const triggerPath of [snapshotDir, snapshotThemeDir]) {
    let swapped = false;
    const lstatMock = mock.method(fs, "lstat", async function (target, ...args) {
      try {
        return await originalLstat.call(fs, target, ...args);
      } finally {
        if (!swapped && path.resolve(String(target)) === triggerPath) {
          swapped = true;
          await fs.rename(store.paths.savedDir, swappedOut);
          await fs.rename(replacementSaved, store.paths.savedDir);
        }
      }
    });
    try {
      await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA] }));
      assert.equal(swapped, true);
    } finally {
      lstatMock.mock.restore();
      if (swapped) {
        await fs.rename(store.paths.savedDir, replacementSaved);
        await fs.rename(swappedOut, store.paths.savedDir);
      }
    }
  }

  // Pending journal created mid-plan must fail the post-plan journal recheck.
  const pendingPath = path.join(store.paths.root, ".library-pending");
  let createdJournal = false;
  const journalMock = mock.method(fs, "lstat", async function (target, ...args) {
    try {
      return await originalLstat.call(fs, target, ...args);
    } finally {
      if (!createdJournal && path.resolve(String(target)) === snapshotDir) {
        createdJournal = true;
        await fs.mkdir(pendingPath);
      }
    }
  });
  try {
    await assert.rejects(recoverDeleted(store, { snapshot, ids: [idA] }));
    assert.equal(createdJournal, true);
  } finally {
    journalMock.mock.restore();
    await fs.rm(pendingPath, { recursive: true, force: true });
  }

  assert.deepEqual(await recoverDeleted(store, { snapshot, ids: [idA] }), {
    preview: true,
    items: [{ id: idA, action: "keep" }],
  });
});

test("rejects zero-byte referenced managed media in snapshots and tolerates concurrently removed snapshots while listing", async t => {
  const { store, save } = await fixture(t);
  const { id } = await save("Managed", { bytes: pngA });
  const snapshot = await snapshotAfter(store, async staged => {
    await fs.rm(path.join(staged, id), { recursive: true });
  });
  const poster = path.join(store.paths.snapshotsDir, snapshot, id, "poster.png");
  const originalPoster = await fs.readFile(poster);
  await fs.truncate(poster, 0);
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id] }));
  await assert.rejects(recoverDeleted(store, { snapshot, ids: [id], confirm: true }));
  await fs.writeFile(poster, originalPoster);

  // Listing skips a snapshot that disappears between readdir and lstat.
  const ghost = "library-" + randomUUID();
  const ghostDir = path.join(store.paths.snapshotsDir, ghost);
  await fs.mkdir(ghostDir);
  const originalLstat = fs.lstat;
  const lstatMock = mock.method(fs, "lstat", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(ghostDir)) {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    }
    return originalLstat.call(fs, target, ...args);
  });
  try {
    const listed = await recoverDeleted(store, {});
    assert.equal(listed.some(item => item.snapshot === snapshot), true);
    assert.equal(listed.some(item => item.snapshot === ghost), false);
  } finally {
    lstatMock.mock.restore();
    await fs.rm(ghostDir, { recursive: true, force: true });
  }
});

test("confirmation rejects same-size media changes after planning without touching the live library", async t => {
  const {store, save} = await fixture(t);
  const {id} = await save("Recover me", {bytes: pngB});
  const {id: keep} = await save("Keep me");
  const snapshot = await snapshotAfter(store, staged => fs.rm(path.join(staged, id), {recursive: true}));
  const dir = path.join(store.paths.snapshotsDir, snapshot, id);
  const {background} = await readJson(path.join(dir, "background.json"));
  const file = path.join(dir, background.image);
  const original = await fs.readFile(file);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  const before = await fs.readFile(path.join(store.paths.savedDir, keep, "theme.json"));

  const mkdir = fs.mkdir;
  let replaced = false;
  t.mock.method(fs, "mkdir", async (target, ...args) => {
    const result = await mkdir(target, ...args);
    if (path.basename(target) === id && path.basename(path.dirname(target)) === "next") {
      await fs.writeFile(file, changed);
      replaced = true;
    }
    return result;
  });
  await assert.rejects(recoverDeleted(store, {snapshot, ids: [id], confirm: true}), /恢复校验失败/);
  assert.equal(replaced, true);
  assert.deepEqual(await fs.readdir(store.paths.savedDir), [keep]);
  assert.deepEqual(await fs.readFile(path.join(store.paths.savedDir, keep, "theme.json")), before);
  assert.deepEqual(await fs.readFile(file), changed);
  assert.deepEqual(await fs.readdir(store.paths.stagingDir), []);
});

test("a preview never streams snapshot media to compute confirmation digests", async t => {
  const {store, save} = await fixture(t);
  const {id} = await save("Preview");
  const snapshot = await snapshotAfter(store, staged => fs.rm(path.join(staged, id), {recursive: true}));
  const dir = path.join(store.paths.snapshotsDir, snapshot, id);
  const {background} = await readJson(path.join(dir, "background.json"));
  const file = path.join(dir, background.image);
  const open = fs.open;
  let mediaOpens = 0;
  t.mock.method(fs, "open", (target, ...args) => {
    if (target === file) mediaOpens++;
    return open(target, ...args);
  });
  assert.deepEqual((await recoverDeleted(store, {snapshot})).items, [{id, action:"restore"}]);
  assert.equal(mediaOpens, 0);
});
