import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackgroundStore, mutateLibrary } from "../src/theme-core.mjs";
import { exportThemes, importThemes } from "../src/theme-archive.mjs";
import { changeLibrary, inspectLibrary, relink } from "../src/theme-library.mjs";
import { recoverDeleted } from "../src/theme-recovery.mjs";

const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function mp4Fixture(marker) {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(ftyp.length, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftyp.write("isom", 8, "ascii");
  ftyp.writeUInt32BE(512, 12);
  ftyp.write("isom", 16, "ascii");
  ftyp.write("mp41", 20, "ascii");
  return Buffer.concat([ftyp, Buffer.from(marker, "ascii")]);
}

const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + "\n");
const savedFile = (store, id, name) => path.join(store.paths.savedDir, id, name);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-replace-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = new BackgroundStore({ root: path.join(root, "target") });
  const imagePath = path.join(root, "poster.png");
  const video1Bytes = mp4Fixture("VIDEO-ONE-PAYLOAD");
  const video2Bytes = mp4Fixture("VIDEO-TWO-PAYLOAD");
  const video1Path = path.join(root, "video-one.mp4");
  const video2Path = path.join(root, "video-two.mp4");
  await fs.writeFile(imagePath, png);
  await fs.writeFile(video1Path, video1Bytes);
  await fs.writeFile(video2Path, video2Bytes);

  let archiveSeq = 0;
  async function exportVideoWithId(id, name, videoPath, videoPositionSec) {
    const seq = ++archiveSeq;
    const source = new BackgroundStore({ root: path.join(root, `source-${seq}`) });
    const directory = path.join(root, `archive-${seq}`);
    await source.commitImport({ type: "video", imagePath, videoPath });
    const created = await source.saveCurrentTheme(name, { videoPositionSec });
    if (created.id !== id) {
      const fromDir = path.join(source.paths.savedDir, created.id);
      const toDir = path.join(source.paths.savedDir, id);
      await fs.rename(fromDir, toDir);
      const meta = await readJson(path.join(toDir, "theme.json"));
      await writeJson(path.join(toDir, "theme.json"), { ...meta, id });
    }
    const result = await exportThemes(source, { directory, ids: [id] });
    assert.equal(result.exported, 1);
    return directory;
  }

  return {
    root, target, imagePath, video1Path, video2Path, video1Bytes, video2Bytes,
    exportVideoWithId,
  };
}

test("same-ID replacement of an active applied video fences old playback without altering active media", async t => {
  const { root, target, imagePath, video1Path, video2Path, video1Bytes, video2Bytes, exportVideoWithId } = await fixture(t);

  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const { id } = await target.saveCurrentTheme("Video One", { videoPositionSec: 12.5 });
  const applied = await target.useSavedTheme(id);
  const oldGen = applied.manifest.generation;
  assert.equal(applied.manifest.savedThemeId, id);
  assert.equal(applied.videoPositionSec, 12.5);
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, true);

  const archive = await exportVideoWithId(id, "Video Two", video2Path, 47.25);
  const result = await importThemes(target, { directory: archive, mode: "replace", confirm: true });
  assert.equal(result.imported, 1);
  assert.equal(result.items[0].action, "replace");

  // Active media remains untouched and is not auto-applied.
  const activeAfter = await target.readActiveManifest();
  assert.equal(activeAfter.generation, oldGen);
  assert.equal(activeAfter.savedThemeId, id);
  assert.deepEqual(await fs.readFile(await target.activeVideoPath()), video1Bytes);

  // inspectLibrary must not mark the newly replaced video as current.
  const inspected = (await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id);
  assert.equal(inspected.current, false);
  assert.equal(inspected.name, "Video Two");
  assert.equal(inspected.videoPositionSec, 47.25);

  // Guarded playback writes from the old video must be rejected (different or equal position).
  const staleWrite = await target.updateSavedThemeVideoPosition(id, 99.5, {
    expectedGeneration: oldGen,
    sampledAt: Date.now() + 5000,
  });
  assert.equal(staleWrite.ok, false);
  assert.equal(staleWrite.stale, "generation");
  const staleSamePos = await target.updateSavedThemeVideoPosition(id, 47.25, {
    expectedGeneration: oldGen,
    sampledAt: Date.now() + 6000,
  });
  assert.equal(staleSamePos.ok, false);
  assert.equal(staleSamePos.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 47.25);

  // Plain two-argument explicit updates remain compatible and preserve the fence.
  const explicit = await target.updateSavedThemeVideoPosition(id, 49.5);
  assert.equal(explicit.ok, true);
  assert.equal(explicit.positionSec, 49.5);
  const stillStale = await target.updateSavedThemeVideoPosition(id, 105, { expectedGeneration: oldGen });
  assert.equal(stillStale.ok, false);
  assert.equal(stillStale.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 49.5);

  // Internal fence must never leak into portable exports.
  const reExportDir = path.join(root, "re-export");
  await exportThemes(target, { directory: reExportDir, ids: [id] });
  const exportedMeta = await readJson(path.join(reExportDir, "themes", id, "theme.json"));
  assert.equal("minActiveGeneration" in exportedMeta, false);
  assert.equal("savedGeneration" in exportedMeta, false);
  assert.equal("activeUpdatedAt" in exportedMeta, false);

  // Re-applying the imported theme switches active media and restores normal guarded progress writes.
  const reapplied = await target.useSavedTheme(id);
  assert.equal(reapplied.videoPositionSec, 49.5);
  assert.ok(reapplied.manifest.generation > oldGen);
  assert.deepEqual(await fs.readFile(await target.activeVideoPath()), video2Bytes);
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, true);

  const liveWrite = await target.updateSavedThemeVideoPosition(id, 61.25, {
    expectedGeneration: reapplied.manifest.generation,
    sampledAt: Date.now() + 10_000,
  });
  assert.equal(liveWrite.ok, true);
  assert.equal(liveWrite.positionSec, 61.25);
  assert.equal(await target.getSavedThemeVideoPosition(id), 61.25);
});

test("same-ID replacement covers active saveCurrentTheme generation without savedThemeId and repeated replace", async t => {
  const { target, imagePath, video1Path, video2Path, video1Bytes, video2Bytes, exportVideoWithId } = await fixture(t);

  const initial = await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  assert.equal(initial.savedThemeId, undefined);
  const { id } = await target.saveCurrentTheme("Saved Live", { videoPositionSec: 15.25 });
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, true);

  // Guarded playback works normally before replacement.
  const beforeWrite = await target.updateSavedThemeVideoPosition(id, 18.5, { expectedGeneration: initial.generation });
  assert.equal(beforeWrite.ok, true);
  assert.equal(await target.getSavedThemeVideoPosition(id), 18.5);

  const archive1 = await exportVideoWithId(id, "Imported V2", video2Path, 52.75);
  await importThemes(target, { directory: archive1, mode: "replace", confirm: true });

  assert.equal((await target.readActiveManifest()).generation, initial.generation);
  assert.deepEqual(await fs.readFile(await target.activeVideoPath()), video1Bytes);
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, false);

  const blocked1 = await target.updateSavedThemeVideoPosition(id, 88, { expectedGeneration: initial.generation });
  assert.equal(blocked1.ok, false);
  assert.equal(blocked1.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 52.75);

  // A second same-ID replacement before re-applying must preserve the fence.
  const archive2 = await exportVideoWithId(id, "Imported V2 Revised", video2Path, 63.5);
  await importThemes(target, { directory: archive2, mode: "replace", confirm: true });
  const blocked2 = await target.updateSavedThemeVideoPosition(id, 92, { expectedGeneration: initial.generation });
  assert.equal(blocked2.ok, false);
  assert.equal(blocked2.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 63.5);

  // Re-applying via loadSavedTheme + commitImport restores current status and guarded writes.
  const loaded = await target.loadSavedTheme(id);
  assert.equal(loaded.videoPositionSec, 63.5);
  const nextActive = await target.commitImport(loaded.input);
  assert.ok(nextActive.generation > initial.generation);
  assert.deepEqual(await fs.readFile(await target.activeVideoPath()), video2Bytes);
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, true);

  const resumed = await target.updateSavedThemeVideoPosition(id, 70.5, { expectedGeneration: nextActive.generation });
  assert.equal(resumed.ok, true);
  assert.equal(await target.getSavedThemeVideoPosition(id), 70.5);
});

test("delete followed by import while old active savedThemeId remains fences old playback", async t => {
  const { target, imagePath, video1Path, video2Path, video1Bytes, video2Bytes, exportVideoWithId } = await fixture(t);

  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const { id } = await target.saveCurrentTheme("Original Video", { videoPositionSec: 9.5 });
  const applied = await target.useSavedTheme(id);
  const oldGen = applied.manifest.generation;

  assert.equal(await target.deleteSavedTheme(id), true);
  assert.equal((await target.readActiveManifest()).savedThemeId, id);
  assert.deepEqual(await fs.readFile(await target.activeVideoPath()), video1Bytes);

  const archive = await exportVideoWithId(id, "Reimported Video", video2Path, 33.5);
  const imported = await importThemes(target, { directory: archive, mode: "keep", confirm: true });
  assert.equal(imported.imported, 1);
  assert.equal(imported.items[0].action, "import");

  const inspected = await inspectLibrary(target, "codex");
  const entry = inspected.view.themes.find(item => item.id === id);
  assert.equal(entry.current, false);
  assert.equal(entry.videoPositionSec, 33.5);

  const stale = await target.updateSavedThemeVideoPosition(id, 77, { expectedGeneration: oldGen });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 33.5);

  const afterApply = await changeLibrary(target, "codex", {
    revision: inspected.view.revision,
    action: "apply",
    ids: [id],
  });
  assert.equal(afterApply.themes.find(item => item.id === id)?.current, true);
  assert.deepEqual(await fs.readFile(await target.activeVideoPath()), video2Bytes);

  const newGen = (await target.readActiveManifest()).generation;
  const ok = await target.updateSavedThemeVideoPosition(id, 41.25, { expectedGeneration: newGen });
  assert.equal(ok.ok, true);
  assert.equal(await target.getSavedThemeVideoPosition(id), 41.25);
});

test("fence is only added for a real prior binding, never on empty root or unrelated active theme", async t => {
  const { root, target, imagePath, video1Path, video2Path, exportVideoWithId } = await fixture(t);

  const archive = await exportVideoWithId("theme-clean-import", "Clean Video", video2Path, 22.5);
  const emptyTarget = new BackgroundStore({ root: path.join(root, "empty-target") });
  await importThemes(emptyTarget, { directory: archive, confirm: true });
  const archiveMeta = await readJson(path.join(archive, "themes", "theme-clean-import", "theme.json"));
  const emptyMeta = await readJson(savedFile(emptyTarget, "theme-clean-import", "theme.json"));
  assert.deepEqual(emptyMeta, archiveMeta);
  assert.equal("minActiveGeneration" in emptyMeta, false);

  // Active unrelated theme must not cause a fence on a newly imported different ID.
  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const other = await target.saveCurrentTheme("Active Other", { videoPositionSec: 5 });
  await target.useSavedTheme(other.id);
  await importThemes(target, { directory: archive, confirm: true });
  const unrelatedMeta = await readJson(savedFile(target, "theme-clean-import", "theme.json"));
  assert.deepEqual(unrelatedMeta, archiveMeta);
  assert.equal("minActiveGeneration" in unrelatedMeta, false);
});

test("relinking an active local video to a different local video fences old guarded playback", async t => {
  const { root, imagePath, video1Bytes, video2Bytes } = await fixture(t);

  for (const mode of ["saveCurrentTheme", "useSavedTheme"]) {
    const store = new BackgroundStore({ root: path.join(root, `relink-${mode}`) });
    const localVideo1 = path.join(root, `local-1-${mode}.mp4`);
    const localVideo2 = path.join(root, `local-2-${mode}.mp4`);
    await fs.writeFile(localVideo1, video1Bytes);
    await fs.writeFile(localVideo2, video2Bytes);

    const committed = await store.commitImport({
      type: "video",
      imagePath,
      videoPath: localVideo1,
      source: "local",
    });
    const { id } = await store.saveCurrentTheme("Local Scene", { videoPositionSec: 14.5 });
    const oldGen = mode === "useSavedTheme"
      ? (await store.useSavedTheme(id)).manifest.generation
      : committed.generation;
    assert.equal((await inspectLibrary(store, "codex")).view.themes.find(item => item.id === id)?.current, true);

    await fs.unlink(localVideo1);
    const relinked = await relink(store, "codex", { ids: [id], file: localVideo2, confirm: true });
    assert.equal(relinked.confirmed, true);
    assert.equal(relinked.changes[0].reapplyRequired, true);

    const entry = (await inspectLibrary(store, "codex")).view.themes.find(item => item.id === id);
    assert.equal(entry.missing, false);
    assert.equal(entry.current, false);
    assert.equal(entry.videoPositionSec, 14.5);

    const blocked = await store.updateSavedThemeVideoPosition(id, 91, {
      expectedGeneration: oldGen,
      sampledAt: Date.now() + 5000,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stale, "generation");
    assert.equal(await store.getSavedThemeVideoPosition(id), 14.5);

    // Explicit two-argument update still works.
    const explicit = await store.updateSavedThemeVideoPosition(id, 21.5);
    assert.equal(explicit.ok, true);
    assert.equal(await store.getSavedThemeVideoPosition(id), 21.5);

    // Export with media must not leak the internal fence.
    const exportDir = path.join(root, `relink-export-${mode}`);
    await exportThemes(store, { directory: exportDir, ids: [id], media: true });
    const exportedMeta = await readJson(path.join(exportDir, "themes", id, "theme.json"));
    assert.equal("minActiveGeneration" in exportedMeta, false);

    // Re-applying restores current status and normal guarded playback writes.
    const reapplied = await store.useSavedTheme(id);
    assert.equal(reapplied.videoPositionSec, 21.5);
    assert.equal(await fs.realpath(await store.activeVideoPath()), await fs.realpath(localVideo2));
    assert.deepEqual(await fs.readFile(await store.activeVideoPath()), video2Bytes);
    assert.equal((await inspectLibrary(store, "codex")).view.themes.find(item => item.id === id)?.current, true);

    const resumed = await store.updateSavedThemeVideoPosition(id, 36.75, {
      expectedGeneration: reapplied.manifest.generation,
      sampledAt: Date.now() + 10_000,
    });
    assert.equal(resumed.ok, true);
    assert.equal(await store.getSavedThemeVideoPosition(id), 36.75);
  }
});

test("rollback after same-ID replacement cannot un-fence old video progress or current marker", async t => {
  const { target, imagePath, video1Path, video2Path, exportVideoWithId } = await fixture(t);

  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const { id } = await target.saveCurrentTheme("Video One", { videoPositionSec: 12.5 });
  const applied = await target.useSavedTheme(id);
  const oldGen = applied.manifest.generation;

  const archive = await exportVideoWithId(id, "Video Two", video2Path, 47.25);
  await importThemes(target, { directory: archive, mode: "replace", confirm: true });

  // A failed switch rollback bumps active.generation past minActiveGeneration.
  const snap = await target.snapshot();
  assert.equal(snap.manifest.savedThemeId, undefined);
  await target.commitImport({ type: "image", imagePath });
  const restored = await target.restoreSnapshot(snap);
  assert.ok(restored.generation > oldGen + 1);
  assert.equal(restored.savedThemeId, undefined);
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, false);

  const staleAfterRollback = await target.updateSavedThemeVideoPosition(id, 99.5, {
    expectedGeneration: restored.generation,
    sampledAt: Date.now() + 5000,
  });
  assert.equal(staleAfterRollback.ok, false);
  assert.equal(staleAfterRollback.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 47.25);
});

test("guarded writes require positive active binding even after delete-and-reimport or across sibling themes", async t => {
  const { target, imagePath, video1Path, video2Path, exportVideoWithId } = await fixture(t);

  // Active video saved via saveCurrentTheme (active.savedThemeId is absent).
  const initial = await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const { id } = await target.saveCurrentTheme("Original", { videoPositionSec: 11 });
  const archive = await exportVideoWithId(id, "Replacement", video2Path, 44.5);

  // Delete then re-import with same ID (action === "import", not "replace").
  assert.equal(await target.deleteSavedTheme(id), true);
  const imported = await importThemes(target, { directory: archive, mode: "keep", confirm: true });
  assert.equal(imported.items[0].action, "import");

  const stale = await target.updateSavedThemeVideoPosition(id, 88.5, {
    expectedGeneration: initial.generation,
    sampledAt: Date.now() + 5000,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 44.5);

  // Unrelated video theme B cannot receive guarded writes from active video theme A.
  await target.useSavedTheme(id);
  const activeGen = (await target.readActiveManifest()).generation;
  const archiveB = await exportVideoWithId("theme-sibling-b", "Sibling B", video1Path, 7.25);
  await importThemes(target, { directory: archiveB, confirm: true });
  const crossTheme = await target.updateSavedThemeVideoPosition("theme-sibling-b", 60, {
    expectedGeneration: activeGen,
    sampledAt: Date.now() + 5000,
  });
  assert.equal(crossTheme.ok, false);
  assert.equal(crossTheme.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition("theme-sibling-b"), 7.25);
});

test("loadSavedTheme to commitImport rejects a concurrent same-ID replacement", async t => {
  const { target, imagePath, video1Path, video2Path, exportVideoWithId } = await fixture(t);

  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const { id } = await target.saveCurrentTheme("Video One", { videoPositionSec: 15 });
  const loaded = await target.loadSavedTheme(id);

  // Another process replaces the saved theme before commitImport runs.
  const archive = await exportVideoWithId(id, "Video Two", video2Path, 55);
  await importThemes(target, { directory: archive, mode: "replace", confirm: true });

  await assert.rejects(() => target.commitImport(loaded.input), /changed during apply/i);
});

test("recoverDeleted fences stale older snapshots of an active ID while preserving exact undo", async t => {
  const { target, imagePath, video1Path, video2Path, exportVideoWithId } = await fixture(t);

  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const { id } = await target.saveCurrentTheme("Video One", { videoPositionSec: 10 });
  // Snapshot 1 holds Video One.
  await mutateLibrary(target, async staged => {
    await fs.rm(path.join(staged, id), { recursive: true });
  });
  const snapVideo1 = (await fs.readdir(target.paths.snapshotsDir)).find(name => name.startsWith("library-"));

  // Import & activate Video Two under the same ID, then delete it (creates Snapshot 2 with Video Two).
  const archive2 = await exportVideoWithId(id, "Video Two", video2Path, 50);
  await importThemes(target, { directory: archive2, confirm: true });
  const applied2 = await target.useSavedTheme(id);
  const gen2 = applied2.manifest.generation;
  const beforeSnap2 = new Set(await fs.readdir(target.paths.snapshotsDir));
  await mutateLibrary(target, async staged => {
    await fs.rm(path.join(staged, id), { recursive: true });
  });
  const snapVideo2 = (await fs.readdir(target.paths.snapshotsDir)).find(name => name.startsWith("library-") && !beforeSnap2.has(name));

  // Recovering OLD Video One while Video Two is active must fence it.
  await recoverDeleted(target, { snapshot: snapVideo1, ids: [id], confirm: true });
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, false);
  const blocked = await target.updateSavedThemeVideoPosition(id, 99, { expectedGeneration: gen2 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(id), 10);

  // Deleting and recovering exact active Video Two (undo) preserves binding seamlessly.
  await target.deleteSavedTheme(id);
  await recoverDeleted(target, { snapshot: snapVideo2, ids: [id], confirm: true });
  assert.equal((await inspectLibrary(target, "codex")).view.themes.find(item => item.id === id)?.current, true);
  const allowed = await target.updateSavedThemeVideoPosition(id, 52.5, { expectedGeneration: gen2 });
  assert.equal(allowed.ok, true);
  assert.equal(await target.getSavedThemeVideoPosition(id), 52.5);
});

test("only the last save owns progress, including after rollback", async t => {
  const { target, imagePath, video1Path } = await fixture(t);
  const live = await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const a = await target.saveCurrentTheme("First");
  const b = await target.saveCurrentTheme("Second");
  for (const active of [live, null]) {
    const { generation } = active ?? await target.restoreSnapshot(await target.snapshot());
    const guard = { expectedGeneration: generation };
    assert.equal(await target.isSavedThemeBoundToActive(a.id), false);
    assert.equal((await target.updateSavedThemeVideoPosition(a.id, 27, guard)).ok, false);
    assert.equal((await target.updateSavedThemeVideoPosition(b.id, 35, guard)).ok, true);
    const { view } = await inspectLibrary(target, "codex");
    assert.deepEqual(view.themes.filter(row => row.current).map(row => row.id), [b.id]);
  }
});

test("copying the library to favorite A does not invalidate a pending apply of B", async t => {
  const { target, imagePath, video1Path } = await fixture(t);
  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const a = await target.saveCurrentTheme("A");
  const b = await target.saveCurrentTheme("B");
  const { input } = await target.loadSavedTheme(b.id);
  const { view } = await inspectLibrary(target, "codex");
  await changeLibrary(target, "codex", { revision: view.revision, action: "edit", ids: [a.id], patch: { favorite: true } });
  assert.equal((await target.commitImport(input)).savedThemeId, b.id);
});

test("unreadable newest save permits media recovery but cannot rebind the previous owner", async t => {
  const { target, imagePath, video1Path, video1Bytes } = await fixture(t);

  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const a = await target.saveCurrentTheme("Video A", { videoPositionSec: 11.5 });
  const { manifest: active } = await target.useSavedTheme(a.id);
  const b = await target.saveCurrentTheme("Video B", { videoPositionSec: 37.25 });
  const bMetaPath = savedFile(target, b.id, "theme.json");

  const realReadFile = fs.readFile;
  const eacces = Object.assign(new Error(`EACCES: permission denied, open '${bMetaPath}'`), { code: "EACCES" });
  t.mock.method(fs, "readFile", (file, ...args) => {
    if (String(file) === bMetaPath) return Promise.reject(eacces);
    return realReadFile.call(fs, file, ...args);
  });

  const snap = await target.snapshot();
  assert.equal(snap.manifest.savedThemeId, undefined);
  assert.equal(await target.isSavedThemeBoundToActive(a.id), false);
  assert.equal(await target.isSavedThemeBoundToActive("builtin-gallery", {
    ...active, savedThemeId: "builtin-gallery",
  }), false);
  const guarded = await target.updateSavedThemeVideoPosition(a.id, 88, { expectedGeneration: active.generation });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.stale, "generation");
  assert.equal(await target.getSavedThemeVideoPosition(a.id), 11.5);

  const c = await target.saveCurrentTheme("Video C", { videoPositionSec: 4.5 });
  assert.equal(c.name, "Video C");
  await target.commitImport({ type: "image", imagePath });
  const restored = await target.restoreSnapshot(snap);
  assert.equal(restored.savedThemeId, undefined);
  const restoredVideo = await fs.readFile(await target.activeVideoPath());
  assert.equal(restoredVideo.equals(video1Bytes), true);
});

test("corrupt newest same-generation save never falls back to older playback owner", async t => {
  const { target, imagePath, video1Path } = await fixture(t);
  await target.commitImport({ type: "video", imagePath, videoPath: video1Path });
  const a = await target.saveCurrentTheme("Video A", { videoPositionSec: 11.5 });
  const { manifest: active } = await target.useSavedTheme(a.id);
  const b = await target.saveCurrentTheme("Video B", { videoPositionSec: 45 });
  const bMetaPath = savedFile(target, b.id, "theme.json");
  const originalMeta = await fs.readFile(bMetaPath, "utf8");

  const modes = [
    { label: "truncated", corruptCount: 1, apply: () => fs.writeFile(bMetaPath, "{bad") },
    { label: "empty", corruptCount: 1, apply: () => fs.writeFile(bMetaPath, "") },
    {
      label: "oversized",
      corruptCount: 1,
      apply: () => fs.writeFile(bMetaPath, JSON.stringify({ ...JSON.parse(originalMeta), pad: "x".repeat(257 * 1024) })),
    },
    {
      label: "non-regular",
      corruptCount: 1,
      apply: async () => {
        await fs.rm(bMetaPath);
        await fs.mkdir(bMetaPath);
      },
      revert: () => fs.rm(bMetaPath, { recursive: true, force: true }),
    },
    { label: "missing", corruptCount: 1, apply: () => fs.rm(bMetaPath) },
    { label: "bad-shape", corruptCount: 1, apply: () => fs.writeFile(bMetaPath, "[]") },
    {
      label: "incomplete-binding",
      corruptCount: 0,
      apply: () => fs.writeFile(bMetaPath, JSON.stringify({ ...JSON.parse(originalMeta), activeUpdatedAt: undefined })),
    },
    {
      label: "invalid-date",
      corruptCount: 0,
      apply: () => fs.writeFile(bMetaPath, JSON.stringify({ ...JSON.parse(originalMeta), savedAt: "not-a-date" })),
    },
  ];

  for (const mode of modes) {
    await mode.apply();
    try {
      assert.equal(await target.isSavedThemeBoundToActive(a.id), false, `${mode.label}: bound`);
      const snap = await target.snapshot();
      try {
        assert.equal(snap.manifest.savedThemeId, undefined, `${mode.label}: snapshot owner`);
      } finally {
        await target.clearSnapshot(snap);
      }
      const guarded = await target.updateSavedThemeVideoPosition(a.id, 88, { expectedGeneration: active.generation });
      assert.equal(guarded.ok, false, `${mode.label}: guarded ok`);
      assert.equal(guarded.stale, "generation", `${mode.label}: guarded stale`);
      assert.equal(await target.getSavedThemeVideoPosition(a.id), 11.5, `${mode.label}: position preserved`);
      const { view } = await inspectLibrary(target, "codex");
      assert.equal(view.corruptCount ?? 0, mode.corruptCount, `${mode.label}: manager corruptCount`);
      assert.equal(view.themes.some(item => item.id === a.id), true, `${mode.label}: healthy listed`);
      assert.equal(view.themes.some(item => item.id === b.id), mode.corruptCount === 0, `${mode.label}: corrupt isolated`);
      assert.equal(view.themes.some(item => item.current), false, `${mode.label}: manager current`);
    } finally {
      if (mode.revert) await mode.revert();
      await fs.writeFile(bMetaPath, originalMeta);
    }
    assert.equal(await target.isSavedThemeBoundToActive(a.id), false, `${mode.label}: after repair`);
  }
});
