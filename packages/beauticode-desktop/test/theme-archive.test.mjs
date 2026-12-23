import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackgroundStore, MAX_IMAGE_BYTES } from "../src/theme-core.mjs";
import { exportThemes, importThemes } from "../src/theme-archive.mjs";

const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
const write = (file, value) => fs.writeFile(file, JSON.stringify(value));
const saved = (store, id, file) => path.join(store.paths.savedDir, id, file);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-archive-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = new BackgroundStore({ root: path.join(root, "source") });
  const target = new BackgroundStore({ root: path.join(root, "target") });
  const directory = path.join(root, "archive");
  const imagePath = path.join(root, "private-picture.png");
  const videoPath = path.join(root, "private-video.mov");
  await fs.writeFile(imagePath, png);
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex"));
  const save = async (name, input = {}) => {
    await source.commitImport({ type: "image", imagePath, ...input });
    return (await source.saveCurrentTheme(name, { videoPositionSec: 12.75 })).id;
  };
  return { root, source, target, directory, imagePath, videoPath, save };
}

async function rehash(directory, id, name) {
  const file = path.join(directory, "manifest.json");
  const index = await read(file);
  const bytes = await fs.readFile(path.join(directory, "themes", id, name));
  index.themes.find(item => item.id === id).files[name] = createHash("sha256").update(bytes).digest("hex");
  await write(file, index);
}

test("partial export and import preserve core effects and only approved metadata", async t => {
  const { source, target, directory, save } = await fixture(t);
  const id = await save("雨景", { effects: { preset: "gallery" } });
  await save("Other");
  const file = saved(source, id, "theme.json");
  const meta = await read(file);
  const extra = { favorite: true, tags: ["雨", "night"], lastUsedAt: meta.savedAt };
  await write(file, { ...meta, ...extra, token: "PRIVATE", provenance: { secret: "PRIVATE" } });
  const bgFile = saved(source, id, "background.json");
  const bg = await read(bgFile);
  bg.background.effects.secret = "PRIVATE";
  await write(bgFile, bg);
  await fs.writeFile(saved(source, id, "credentials.txt"), "PRIVATE");

  const result = await exportThemes(source, { directory, ids: [id] });
  assert.equal(result.exported, 1);
  assert.deepEqual(await fs.readdir(path.join(directory, "themes")), [id]);
  const dir = path.join(directory, "themes", id);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["background.json", "poster.png", "theme.json"]);
  const { savedGeneration, activeUpdatedAt, ...portable } = meta;
  assert.equal(typeof savedGeneration, "number");
  assert.equal(typeof activeUpdatedAt, "string");
  assert.deepEqual(await read(path.join(dir, "theme.json")), { ...portable, ...extra });
  assert.doesNotMatch(await fs.readFile(path.join(dir, "background.json"), "utf8"), /PRIVATE/);

  const preview = await importThemes(target, { directory });
  assert.equal(preview.preview, true);
  assert.equal(preview.planned, 1);
  assert.equal(preview.imported, 0);
  await assert.rejects(fs.stat(target.paths.root), { code: "ENOENT" });
  const done = await importThemes(target, { directory, confirm: true });
  assert.equal(done.imported, 1);
  assert.doesNotMatch(JSON.stringify([preview, result, done]), /PRIVATE|雨景|bc-archive-/);
  assert.deepEqual(await read(saved(target, id, "theme.json")), { ...portable, ...extra });
  const { input } = await target.loadSavedTheme(id);
  assert.equal(input.effects.preset, "gallery");
  assert.deepEqual(await fs.readFile(input.imagePath), png);
});

test("catalog provenance survives a portable round trip without unknown fields", async t => {
  const { source, target, directory, save } = await fixture(t);
  const provenance = { source: "hnnulwh", sourceSkinId: "skin-abcdefgh", sourceVersion: "1.2.0", onlineAvailable: false };
  const id = await save("Gallery", { provenance: { ...provenance, private: "not-portable" } });
  await exportThemes(source, { directory, media: true });
  await importThemes(target, { directory, confirm: true });
  assert.deepEqual((await target.loadSavedTheme(id)).input.provenance, provenance);
  assert.deepEqual((await target.listSavedThemes())[0].provenance, provenance);
});

test("local primaries require opt-in and become self-contained managed files", async t => {
  const { root, source, target, directory, save, imagePath, videoPath } = await fixture(t);
  const image = await save("Local", { source: "local" });
  const video = await save("Video", { type: "video", videoPath, source: "local" });
  const skipped = await exportThemes(source, { directory: path.join(root, "default") });
  assert.equal(skipped.skipped, 2);
  assert.equal(skipped.exported, 0);
  assert.equal((await exportThemes(source, { directory, media: true })).exported, 2);
  await fs.unlink(imagePath);
  await fs.unlink(videoPath);
  for (const id of [image, video]) {
    const bg = await read(path.join(directory, "themes", id, "background.json"));
    assert.equal(bg.background.source, undefined);
    assert.doesNotMatch(JSON.stringify(bg), /private-|bc-archive-/);
  }
  const done = await importThemes(target, { directory, ids: [video], confirm: true });
  assert.equal(done.imported, 1);
  assert.deepEqual(await fs.readdir(target.paths.savedDir), [video]);
  const { input, videoPositionSec } = await target.loadSavedTheme(video);
  assert.equal(input.source, "managed");
  assert.equal(videoPositionSec, 12.75);
  assert.equal(path.dirname(input.videoPath), path.join(target.paths.savedDir, video));
  assert.deepEqual(await fs.readFile(input.imagePath), png);
});

test("confirmation rechecks conflicts, keeps, copies and replaces without editing old files", async t => {
  const { source, target, directory, save } = await fixture(t);
  const id = await save("Incoming");
  await exportThemes(source, { directory });
  assert.equal((await importThemes(target, { directory })).items[0].conflict, false);
  await target.init();
  await fs.cp(path.join(source.paths.savedDir, id), path.join(target.paths.savedDir, id), { recursive: true });
  const file = saved(target, id, "theme.json");
  await write(file, { ...await read(file), name: "Original" });
  const options = { directory, confirm: true };
  const snapshots = await fs.readdir(target.paths.snapshotsDir);
  const keep = await importThemes(target, options);
  assert.deepEqual(await fs.readdir(target.paths.snapshotsDir), snapshots);
  assert.equal(keep.skipped, 1);
  assert.equal(keep.items[0].conflict, true);
  assert.equal((await read(file)).name, "Original");
  const preview = await importThemes(target, { directory, mode: "copy" });
  const copy = await importThemes(target, { ...options, mode: "copy" });
  assert.deepEqual(copy.items, preview.items);
  const copyId = copy.items[0].targetId;
  assert.notEqual(copyId, id);
  assert.equal((await read(saved(target, copyId, "theme.json"))).id, copyId);
  assert.equal((await read(file)).name, "Original");
  const replace = await importThemes(target, { ...options, mode: "replace" });
  assert.equal(replace.items[0].action, "replace");
  assert.equal((await read(file)).name, "Incoming");
  assert.equal((await target.listSavedThemes()).length, 2);
});

test("a verified archive repairs missing and damaged managed media only after explicit replacement", async t => {
  const { source, directory, save, videoPath } = await fixture(t);
  const image = await save("Picture");
  const video = await save("Clip", { type: "video", videoPath });
  await exportThemes(source, { directory, media: true });
  const picture = (await source.loadSavedTheme(image)).input.imagePath;
  const clip = (await source.loadSavedTheme(video)).input.videoPath;
  await fs.unlink(picture);
  await fs.writeFile(clip, "broken");

  const keep = await importThemes(source, { directory });
  assert.ok(keep.items.every(item => item.conflict && item.action === "skip"));
  const options = { directory, mode: "replace", ids: [image] };
  const plan = await importThemes(source, options);
  assert.equal(plan.items[0].action, "replace");
  await assert.rejects(fs.stat(picture), { code: "ENOENT" });
  const restored = await importThemes(source, { ...options, confirm: true });
  assert.deepEqual(restored.items, plan.items);
  assert.deepEqual(await fs.readFile(picture), png);
  assert.equal(await fs.readFile(clip, "utf8"), "broken");
  await importThemes(source, { ...options, ids: [video], confirm: true });
  assert.deepEqual(await fs.readFile((await source.loadSavedTheme(video)).input.videoPath), await fs.readFile(videoPath));
  assert.equal((await fs.readdir(source.paths.snapshotsDir)).filter(id => id.startsWith("library-")).length, 2);
});

test("an empty destination file never relaxes verification of the selected backup", async t => {
  const { source, directory, save } = await fixture(t);
  const id = await save("Picture");
  await exportThemes(source, { directory, media: true });
  const picture = (await source.loadSavedTheme(id)).input.imagePath;
  await fs.truncate(picture);
  const options = { directory, mode: "replace", ids: [id] };
  assert.equal((await importThemes(source, options)).planned, 1);
  await fs.appendFile(path.join(directory, "themes", id, "poster.png"), "changed");
  await assert.rejects(importThemes(source, { ...options, confirm: true }), /Theme import failed/);
  assert.equal((await fs.stat(picture)).size, 0);
  assert.deepEqual(await fs.readdir(source.paths.snapshotsDir), []);
});

test("duplicate media is detected across ids, distinct effects remain separate", async t => {
  const { source, target, directory, save } = await fixture(t);
  await save("First");
  await save("Second");
  await save("Rain", { effects: { preset: "internal" } });
  await exportThemes(source, { directory });
  const result = await importThemes(target, { directory, confirm: true });
  assert.equal(result.imported, 2);
  assert.equal(result.items.filter(item => item.duplicate).length, 1);
  assert.equal(result.skipped, 1);
});

test("malformed selections, links, traversal and unsafe destinations fail closed", async t => {
  const { root, source, target, directory, save } = await fixture(t);
  const id = await save("Test");
  for (const ids of [["../outside"], ["..\\outside"], ["NUL.txt"], [id, id], ["unknown"]]) {
    await assert.rejects(exportThemes(source, { directory, ids }));
  }
  await assert.rejects(exportThemes(source, { directory: path.join(source.paths.savedDir, "copy") }));
  await exportThemes(source, { directory });
  await assert.rejects(exportThemes(source, { directory }));
  const link = path.join(root, "alias");
  await fs.symlink(directory, link, "junction");
  await assert.rejects(importThemes(target, { directory: link }));
  await assert.rejects(exportThemes(source, { directory: path.join(link, "child") }));
  await assert.rejects(importThemes(target, { directory, mode: "merge" }));
  await assert.rejects(importThemes(target, { directory, confirm: "true" }));
  const poster = path.join(directory, "themes", id, "poster.png");
  await fs.link(poster, path.join(root, "second.png"));
  await assert.rejects(importThemes(target, { directory, confirm: true }));
  await assert.rejects(fs.stat(target.paths.root), { code: "ENOENT" });
});

test("tampering, unsafe references, invalid media and oversize files fail before mutation", async t => {
  const { source, target, directory, save, imagePath } = await fixture(t);
  const id = await save("Test");
  await exportThemes(source, { directory });
  const dir = path.join(directory, "themes", id);
  const file = path.join(dir, "background.json");
  const original = await read(file);
  const reject = () => assert.rejects(importThemes(target, { directory, confirm: true }),
    error => !/private-picture|bc-archive-/.test(error.message));
  for (const background of [
    { type: "image", image: "../poster.png" },
    { type: "image", image: imagePath },
    { type: "image", source: { kind: "local", path: imagePath } },
  ]) {
    await write(file, { ...original, background });
    await rehash(directory, id, "background.json");
    await reject();
  }
  await write(file, original);
  await rehash(directory, id, "background.json");
  const poster = path.join(dir, "poster.png");
  await fs.appendFile(poster, "changed");
  await reject();
  await fs.writeFile(poster, "not a png");
  await rehash(directory, id, "poster.png");
  await reject();
  await fs.truncate(poster, MAX_IMAGE_BYTES + 1);
  await reject();
  await assert.rejects(fs.stat(target.paths.root), { code: "ENOENT" });
});

test("index version, repeated ids, entry count and JSON size are bounded", async t => {
  const { source, target, directory, save } = await fixture(t);
  await save("Test");
  await exportThemes(source, { directory });
  const file = path.join(directory, "manifest.json");
  const index = await read(file);
  const [entry] = index.themes;
  for (const patch of [
    { version: 2 }, { themes: [entry, entry] }, { themes: [{ ...entry, id: "../other" }] },
    { themes: Array.from({ length: 101 }, (_, i) => ({ ...entry, id: "id-" + i })) },
    { extra: "x".repeat(256 * 1024) },
  ]) {
    await write(file, { ...index, ...patch });
    await assert.rejects(importThemes(target, { directory }));
  }
});

test("even rehashed metadata cannot add credentials, trusted provenance or source paths", async t => {
  const { source, target, directory, save, imagePath } = await fixture(t);
  const id = await save("Example");
  await exportThemes(source, { directory });
  const file = path.join(directory, "themes", id, "theme.json");
  const expected = await read(file);
  await write(file, { ...expected, token: "PRIVATE", path: imagePath, provenance: { source: "hnnulwh" } });
  await rehash(directory, id, "theme.json");
  const result = await importThemes(target, { directory, confirm: true });
  assert.equal(result.imported, 1);
  assert.deepEqual(await read(saved(target, id, "theme.json")), expected);
});

test("transaction quota failure preserves the saved library", async t => {
  const { source, target, directory, save, imagePath } = await fixture(t);
  const id = await save("Incoming", { effects: { preset: "gallery" } });
  await exportThemes(source, { directory });
  target.maxSavedThemes = 1;
  await target.commitImport({ type: "image", imagePath });
  const original = await target.saveCurrentTheme("Original");
  const before = await fs.readFile(saved(target, original.id, "theme.json"));
  await assert.rejects(importThemes(target, { directory }));
  await assert.rejects(importThemes(target, { directory, confirm: true }));
  assert.deepEqual(await fs.readdir(target.paths.savedDir), [original.id]);
  assert.deepEqual(await fs.readFile(saved(target, original.id, "theme.json")), before);
  await assert.rejects(fs.stat(path.join(target.paths.savedDir, id)), { code: "ENOENT" });
});

test("preview charges copy bytes but credits the replaced files, even non-primary assets", async t => {
  const { source, target, directory, save } = await fixture(t);
  const id = await save("Incoming");
  await exportThemes(source, { directory });
  await importThemes(target, { directory, confirm: true });
  await fs.writeFile(saved(target, id, "previous-extra.bin"), Buffer.alloc(5));
  target.maxSavedBytes = png.length + 5;
  await assert.rejects(importThemes(target, { directory, mode: "copy" }));
  await assert.rejects(importThemes(target, { directory, mode: "copy", confirm: true }));
  const preview = await importThemes(target, { directory, mode: "replace" });
  const result = await importThemes(target, { directory, mode: "replace", confirm: true });
  assert.deepEqual(result.items, preview.items);
  assert.equal(result.imported, 1);
  await assert.rejects(fs.stat(saved(target, id, "previous-extra.bin")), { code: "ENOENT" });
});

test("over-budget preview on an uninitialized library does not create it", async t => {
  const { source, target, directory, save } = await fixture(t);
  await save("Incoming");
  await exportThemes(source, { directory });
  target.maxSavedBytes = png.length - 1;
  await assert.rejects(importThemes(target, { directory }));
  await assert.rejects(fs.stat(target.paths.root), { code: "ENOENT" });
});

test("repeated CLI keep confirmations import once and leave one recovery snapshot", async t => {
  const { source, target, directory, save } = await fixture(t);
  await save("Concurrent");
  await exportThemes(source, { directory });
  const cli = fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url));
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, "themes", "import", "--host", "codex", "--root", target.paths.root, "--directory", directory, "--confirm"])).stdout);
  const results = [await run(), await run()];
  assert.deepEqual(results.map(r => r.imported), [1, 0]);
  assert.equal(results.every(r => r.preview === false), true);
  assert.equal((await fs.readdir(target.paths.snapshotsDir)).filter(id => id.startsWith("library-")).length, 1);
});

test("import preview fails closed while a library transaction journal is pending", async t => {
  const { source, target, directory, save } = await fixture(t);
  await save("PendingCheck");
  await exportThemes(source, { directory });
  await target.init();
  await fs.mkdir(path.join(target.paths.root, ".library-pending"));
  await assert.rejects(importThemes(target, { directory }));
  await fs.rm(path.join(target.paths.root, ".library-pending"), { recursive: true, force: true });
  const preview = await importThemes(target, { directory });
  assert.equal(preview.planned, 1);
});

test("reserved IDs stay reserved in custom roots without bundled specifications", async t => {
  const { source, target, directory, root, save } = await fixture(t);
  const old = await save("Original");
  await exportThemes(source, { directory, media: true });
  const id = "Builtin-Gallery";
  const parent = path.join(directory, "themes");
  await fs.rename(path.join(parent, old), path.join(parent, id));
  const file = path.join(parent, id, "theme.json");
  await write(file, { ...await read(file), id });
  const index = await read(path.join(directory, "manifest.json"));
  index.themes[0].id = id;
  await write(path.join(directory, "manifest.json"), index);
  await rehash(directory, id, "theme.json");
  for (const mode of ["keep", "replace"]) {
    const preview = await importThemes(target, { directory, mode });
    assert.equal(preview.items[0].action, "skip");
    assert.equal((await importThemes(target, { directory, mode, confirm: true })).imported, 0);
  }
  const copied = await importThemes(target, { directory, mode: "copy", confirm: true });
  assert.equal(copied.imported, 1);
  assert.notEqual(copied.items[0].targetId.toLowerCase(), id.toLowerCase());
  assert.equal((await target.listSavedThemes())[0].id, copied.items[0].targetId);
  await fs.rename(path.join(source.paths.savedDir, old), path.join(source.paths.savedDir, id));
  assert.equal((await source.listSavedThemes()).length, 0);
  assert.equal((await exportThemes(source, {directory: path.join(root, "out"), media: true})).exported, 0);
  await assert.rejects(source.loadSavedTheme(id), /not found/);
  await assert.rejects(source.loadSavedTheme(old), /not found/);
  await assert.rejects(source.deleteSavedTheme(id), /Built-in/);
});

test("a theme name rejected by backup cannot enter the library through save", async t => {
  const { source, save, directory } = await fixture(t);
  await assert.rejects(save("bad\x7fname"), /illegal|invalid/i);
  await save("夜景");
  assert.equal((await exportThemes(source, { directory, media: true })).exported, 1);
});
