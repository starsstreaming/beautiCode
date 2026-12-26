import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { changeLibrary, inspectLibrary, openLibrary, relink } from "../src/theme-library.mjs";
import { mutateLibrary } from "../src/theme-core.mjs";
import { exportConfig, importConfig } from "../src/theme-config.mjs";
import { serveManager } from "../src/theme-server.mjs";
import { recoverDeleted } from "../src/theme-recovery.mjs";
import { legacySnapshot } from "./fixtures/legacy-snapshot.mjs";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
for (const host of ["workbuddy","cursor","doubao","doubaowork"]) {
  test(host + " native state retains preferences and rejects stale or live edits", async t => {
    const { temp, from } = await fixture(t);
    const store = openLibrary(host, temp);
    const original = { dim: 45, alpha: 80, muted: true, themes: [
      { id: "one", name: "Old", type: "image", path: path.join(from, "晨光.png") },
    ] };
    await fs.writeFile(store.stateFile, JSON.stringify(original));
    const { view } = await inspectLibrary(store, host);
    const request = { ids: ["one"], revision: view.revision, action: "edit", patch: { favorite: true, name: "New" } };
    await fs.writeFile(store.runner, "owned");
    await assert.rejects(changeLibrary(store, host, request), /守护/);
    await fs.unlink(store.runner);
    const updated = await changeLibrary(store, host, request);
    assert.equal(updated.themes[0].name, "New");
    await assert.rejects(changeLibrary(store, host, request), /刷新/);
    const selected = await changeLibrary(store, host, { ids: ["one"], revision: updated.revision, action: "apply" });
    assert.equal(selected.themes[0].current, true);
    const state = JSON.parse(await fs.readFile(store.stateFile));
    assert.equal(state.muted, true);
    assert.equal(state.alpha, 80);
    assert.equal(state.dim, 45);
    assert.equal(state.themes[0].favorite, true);
    const file = path.join(from, "移动后.png");
    await fs.rename(state.wallpaper, file);
    assert.equal((await inspectLibrary(store, host)).view.themes[0].relinkable, true);
    await relink(store, host, { ids: ["one"], file, confirm: true });
    assert.equal(JSON.parse(await fs.readFile(store.stateFile)).wallpaper, file);
    assert.deepEqual((await fs.readdir(temp)).filter(name => name.startsWith("state-backup-") || name.endsWith(".tmp")), []);
  });

  test(host + " batch rename requires exactly one name per selected theme", async t => {
    const { temp, from } = await fixture(t);
    const store = openLibrary(host, temp);
    const refs = ["晨光", "夜雨"];
    const original = JSON.stringify({ themes: refs.map((name, i) => ({
      id: "id-" + i, name, type: "image", path: path.join(from, name + ".png"),
    })) });
    await fs.writeFile(store.stateFile, original);
    const { view } = await inspectLibrary(store, host);
    const request = { ids: ["id-0", "id-1"], revision: view.revision, action: "edit" };
    for (const patch of [{ name: "Same" }, { names: ["X", "Y", "unexpected"] }, { names: "XY" }]) {
      await assert.rejects(changeLibrary(store, host, { ...request, patch }));
      assert.equal(await fs.readFile(store.stateFile, "utf8"), original);
    }
    await changeLibrary(store, host, { ...request, patch: { names: ["A", "B"] } });
    assert.deepEqual(JSON.parse(await fs.readFile(store.stateFile)).themes.map(x => x.name), ["A", "B"]);
  });
}
async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc 测试 "));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const store = openLibrary("codex", path.join(temp, "codex"));
  const from = path.join(temp, "原 目录");
  const to = path.join(temp, "新 目录");
  await fs.mkdir(from);
  const ids = [];
  for (const name of ["晨光", "夜雨"]) {
    const imagePath = path.join(from, name + ".png");
    await fs.writeFile(imagePath, png);
    await store.commitImport({ type: "image", imagePath, source: "local", effects: { preset: "gallery" },
      provenance: { source: "hnnulwh", sourceSkinId: "skin-abcdefgh", sourceVersion: "1" } });
    ids.push((await store.saveCurrentTheme(name)).id);
  }
  const inspect = () => inspectLibrary(store, "codex");
  const change = async data => changeLibrary(store, "codex", { revision: (await inspect()).view.revision, ids, ...data });
  return { temp, store, ids, from, to, inspect, change };
}

test("favorite changes reuse managed media and preserve existing legacy snapshots", async t => {
  const { store, from, change } = await fixture(t);
  await store.commitImport({ type: "image", imagePath: path.join(from, "晨光.png"), source: "managed" });
  const { id } = await store.saveCurrentTheme("Managed");
  const legacy = await legacySnapshot(store);
  const media = (await store.loadSavedTheme(id)).input.imagePath;
  const before = await fs.stat(media, { bigint: true });
  const probe = path.join(store.paths.stagingDir, "probe");
  const links = await fs.link(media, probe).then(() => true, () => false);
  if (links) await fs.unlink(probe);
  for (const favorite of [true, false, true]) {
    await change({ ids: [id], action: "edit", patch: { favorite } });
    const after = await fs.stat(media, { bigint: true });
    if (links) assert.equal(after.ino, before.ino);
    assert.equal(after.nlink, before.nlink);
    assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), [legacy]);
    assert.deepEqual(await fs.readdir(store.paths.stagingDir), []);
  }
  const original = path.join(store.paths.snapshotsDir, legacy, id, "theme.json");
  assert.equal(JSON.parse(await fs.readFile(original)).favorite ?? false, false);
  assert.deepEqual(await fs.readFile(media), png);
});

test("a saved library edit is not rejected if refreshing its previews fails", async t => {
  const { store, ids, inspect } = await fixture(t);
  const request = { revision: (await inspect()).view.revision, ids: [ids[0]], action: "edit", patch: { name: "Saved" } };
  const result = await changeLibrary(store, "codex", request, () => { throw new Error("preview unavailable"); });
  assert.deepEqual(result, { committed: true, refreshFailed: true });
  assert.equal((await inspect()).view.themes.find(row => row.id === ids[0]).name, "Saved");
  await assert.rejects(changeLibrary(store, "codex", request), /刷新/);
});

test("equivalent edits preserve the revision and never stage another full backup", async t => {
  const { store, ids, inspect, temp, from } = await fixture(t);
  const { view } = await inspect();
  const edit = { revision: view.revision, ids: [ids[0]], action: "edit", patch: { name: " 晨光 ", favorite: false, tags: [] } };
  const before = await fs.readdir(store.paths.snapshotsDir);
  for (let i = 0; i < 2; i++) {
    assert.equal((await changeLibrary(store, "codex", edit)).revision, view.revision);
  }
  await changeLibrary(store, "codex", { ...edit, ids, patch: { names: ["晨光", "夜雨"] } });
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), before);
  await assert.rejects(changeLibrary(store, "codex", { ...edit, patch: {} }));
  await changeLibrary(store, "codex", { ...edit, ids, patch: { names: ["晨光", "变更"] } });
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), before);
  await assert.rejects(changeLibrary(store, "codex", edit), /刷新/);

  const native = openLibrary("workbuddy", temp);
  const body = JSON.stringify({ themes: [{ id: "one", name: "晨光", type: "image", path: path.join(from, "晨光.png") }] }, null, 2);
  await fs.writeFile(native.stateFile, body);
  const revision = (await inspectLibrary(native, "workbuddy")).view.revision;
  const result = await changeLibrary(native, "workbuddy", { ...edit, ids: ["one"], revision });
  assert.equal(result.revision, revision);
  assert.equal(await fs.readFile(native.stateFile, "utf8"), body);
  assert.ok(!(await fs.readdir(temp)).some(name => name.startsWith("state-backup-")));
});

function failAfterApply(t, store) {
  const apply = store.useSavedTheme.bind(store);
  t.mock.method(store, "useSavedTheme", async id => {
    await apply(id);
    throw new Error("ENOSPC");
  });
}

test("failed second edit, stale requests and failed apply preserve previous selection", async t => {
  const { store, change, ids, inspect } = await fixture(t);
  const before = (await inspect()).view;
  assert.equal(before.themes.find(x => x.current).id, ids[1]);
  await assert.rejects(change({ action: "edit", patch: { names: ["A","invalid/path"] } }));
  assert.deepEqual((await inspect()).view, before);
  await change({ action: "edit", patch: { favorite: true, tags: ["雨"] } });
  await assert.rejects(change({ action: "delete", revision: before.revision }), /刷新/);
  failAfterApply(t, store);
  const previous = await store.readActiveManifest();
  await assert.rejects(change({ action: "apply", ids: [ids[0]] }), /ENOSPC/);
  assert.deepEqual((await store.readActiveManifest()).background, previous.background);
  assert.equal((await inspect()).view.themes.find(x => x.current)?.id, ids[1]);
  t.mock.restoreAll();
  const active = await change({ action: "apply", ids: [ids[0]] });
  assert.equal(active.themes.find(x => x.current).id, ids[0]);
  assert.equal((await store.loadSavedTheme(ids[0])).input.provenance.sourceSkinId, "skin-abcdefgh");
});

test("rollback keeps the newest save of an already applied theme across a restart", async t => {
  const { store, ids, inspect, change } = await fixture(t);
  await change({ action: "apply", ids: [ids[0]] });
  const copy = await store.saveCurrentTheme("晨光副本");
  assert.equal((await inspect()).view.themes.find(theme => theme.current)?.id, copy.id);
  failAfterApply(t, store);
  await assert.rejects(change({ action: "apply", ids: [ids[1]] }), /ENOSPC/);
  const restarted = openLibrary("codex", store.paths.root);
  const { view } = await inspectLibrary(restarted, "codex");
  assert.deepEqual(view.themes.filter(theme => theme.current).map(theme => theme.id), [copy.id]);
});

test("relink and deletion keep external media and can still recover from a legacy snapshot", async t => {
  const { store, ids, from, to, inspect, change } = await fixture(t);
  await fs.rename(from, to);
  const before = await inspect();
  assert.ok(before.view.themes.every(theme => theme.missing));
  const move = confirm => relink(store, "codex", { from, to, confirm });
  assert.equal((await move(false)).changes.length, 2);
  assert.deepEqual((await inspect()).view, before.view);
  const second = path.join(to, "夜雨.png");
  await fs.writeFile(second, "invalid");
  await assert.rejects(move(true));
  assert.deepEqual((await inspect()).view, before.view);
  await fs.writeFile(second, png);
  await move(true);
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);
  assert.equal((await store.loadSavedTheme(ids[1])).input.imagePath, second);
  assert.equal((await inspect()).view.themes.some(theme => theme.current), false);
  await change({ action: "apply", ids: [ids[1]] });
  const snapshot = await legacySnapshot(store);
  await change({ action: "delete" });
  assert.deepEqual(await fs.readFile(second), png);
  assert.equal((await store.listSavedThemes()).length, 0);
  const snapshots = await recoverDeleted(store, {});
  assert.deepEqual(snapshots.map(item => item.snapshot), [snapshot]);
  const plan = await recoverDeleted(store, { snapshot, ids });
  assert.ok(plan.items.every(item => item.action === "restore"));
  await recoverDeleted(store, { snapshot, ids, confirm: true });
  assert.equal((await store.loadSavedTheme(ids[1])).input.imagePath, second);
  assert.ok((await recoverDeleted(store, { snapshot, ids })).items.every(item => item.action === "keep"));
  await assert.rejects(recoverDeleted(store, { snapshot: "../other", confirm: true }));
});

test("a missing poster never redirects a healthy local video or advertises a usable repair", async t => {
  const { store, ids, inspect, from, to } = await fixture(t);
  const videoPath = path.join(from, "雨.mov");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex"));
  await store.commitImport({ type: "video", imagePath: path.join(from, "夜雨.png"), videoPath, source: "local" });
  const { id } = await store.saveCurrentTheme("雨");
  const poster = (await store.loadSavedTheme(id)).input.imagePath;
  const video = async () => (await inspect()).view.themes.find(item => item.id === id);
  await fs.mkdir(to);
  const file = path.join(to, "雨.mov");
  await fs.copyFile(videoPath, file);
  await fs.unlink(poster);
  const fix = confirm => relink(store, "codex", { ids: [id], file, confirm });
  await assert.rejects(fix(false), /封面/);
  await assert.rejects(fix(true), /封面/);
  assert.equal((await video()).missing, true);
  assert.equal((await video()).relinkable, false);
  await fs.rename(path.join(from, "晨光.png"), path.join(to, "晨光.png"));
  const moved = await relink(store, "codex", { from, to, confirm: true });
  assert.deepEqual(moved.changes.map(item => item.id), [ids[0]]);
  assert.equal((await inspect()).rows.find(row => row.id === id).file, videoPath);

  await fs.unlink(videoPath);
  await fs.writeFile(poster, "invalid");
  await assert.rejects(fix(true), /封面/);
  await fs.writeFile(poster, png);
  assert.equal((await video()).relinkable, true);
  assert.equal((await fix(true)).confirmed, true);
  assert.equal((await video()).missing, false);
  assert.equal((await store.loadSavedTheme(id)).input.videoPath, file);
});

test("interruption between directory renames restores originals before initialization", async t => {
  const { store, inspect } = await fixture(t);
  const { root, savedDir, snapshotsDir } = store.paths;
  const before = (await inspect()).view;
  const id = "library-" + randomUUID();
  await fs.mkdir(path.join(root, ".library-pending", id, "next"), { recursive: true });
  await fs.rename(savedDir, path.join(snapshotsDir, id));
  await openLibrary("codex", root).init();
  assert.deepEqual((await inspect()).view, before);
  await assert.rejects(mutateLibrary(store, async dir => {
    await fs.writeFile(path.join(dir, before.themes[0].id, "theme.json"), "{");
  }));
  assert.deepEqual((await inspect()).view, before);
});

test("configuration archive contains no source paths and only replaces matching settings", async t => {
  const { store, temp, ids, change, inspect } = await fixture(t);
  const dir = path.join(temp, "settings");
  await exportConfig(await inspect(), dir, ids);
  assert.ok(!(await fs.readFile(path.join(dir, "config.json"), "utf8")).includes("目录"));
  await change({ action: "edit", patch: { favorite: true } });
  assert.equal((await importConfig(store, dir, ids, false)).preview, true);
  assert.ok((await inspect()).view.themes.every(t => t.favorite));
  await importConfig(store, dir, ids, true);
  assert.ok((await inspect()).view.themes.every(t => !t.favorite));
});

test("loopback enforces host, private path, origin, read-only mode and byte ranges", async t => {
  const { store, ids } = await fixture(t);
  for (const readOnly of [true, false]) {
    const { server, url } = await serveManager(store, "codex", { readOnly });
    t.after(() => server.close());
    const { origin } = new URL(url);
    const request = (route, options) => fetch(new URL(route, url), options);
    assert.equal((await fetch(origin)).status, 403);
    const view = await (await request("./library")).json();
    assert.doesNotMatch(JSON.stringify(view), /目录|sourceSkinId/);
    const args = { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8", origin },
      body: JSON.stringify({ ids, revision: view.revision, action: "edit", patch: { favorite: true } }) };
    assert.equal((await request("./change", { ...args, headers: { ...args.headers, origin: "https://example.org" } })).status, 403);
    assert.equal((await request("./change", args)).status, readOnly ? 405 : 200);
    const response = await request(view.themes[0].preview, { headers: { Range: "bytes=-8" } });
    assert.equal(response.status, readOnly ? 403 : 206);
    if (!readOnly) assert.deepEqual(Buffer.from(await response.arrayBuffer()), png.subarray(-8));
  }
});

test("mixed batch rename patches and DEL control characters in names are rejected", async t => {
  const { store, change, ids, inspect } = await fixture(t);
  const before = (await inspect()).view;
  await assert.rejects(
    change({ action: "edit", patch: { names: ["A", "B"], favorite: true } }),
    /批量重命名/,
  );
  await assert.rejects(
    change({ action: "edit", ids: [ids[0]], patch: { name: "bad\x7fname" } }),
    /名称/,
  );
  assert.deepEqual((await inspect()).view, before);
});

test("config archive rejects symlinked ancestors, bad dates, pending journals and resets stale video timestamp", async t => {
  const { store, temp, ids, inspect } = await fixture(t);
  const realParent = path.join(temp, "real-parent");
  const linkParent = path.join(temp, "link-parent");
  await fs.mkdir(realParent);
  await fs.symlink(realParent, linkParent, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(exportConfig(await inspect(), path.join(linkParent, "out"), ids), /导出目录/);

  const goodDir = path.join(realParent, "good-config");
  await exportConfig(await inspect(), goodDir, ids);
  await assert.rejects(importConfig(store, path.join(linkParent, "good-config"), ids, false), /配置备份/);

  const badDateDir = path.join(temp, "bad-date");
  await fs.mkdir(badDateDir);
  const badItems = [{ id: ids[0], name: "Valid", type: "image", favorite: false, tags: [], lastUsedAt: "not-a-date" }];
  const { createHash } = await import("node:crypto");
  const badSha = createHash("sha256").update(JSON.stringify(badItems)).digest("hex");
  await fs.writeFile(path.join(badDateDir, "config.json"), JSON.stringify({
    schema: "beauticode.theme-config/v1", items: badItems, sha256: badSha,
  }));
  await assert.rejects(importConfig(store, badDateDir, [ids[0]], false), /无效的主题属性/);

  await fs.mkdir(path.join(store.paths.root, ".library-pending"));
  await assert.rejects(importConfig(store, goodDir, ids, false), /恢复/);
  await fs.rm(path.join(store.paths.root, ".library-pending"), { recursive: true, force: true });

  const videoPath = path.join(temp, "sample.mp4");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex"));
  await store.commitImport({ type: "video", videoPath, imagePath: path.join(temp, "原 目录", "晨光.png") });
  const savedVideo = await store.saveCurrentTheme("视频主题", { videoPositionSec: 12 });
  const videoCfgDir = path.join(temp, "video-config");
  await exportConfig(await inspect(), videoCfgDir, [savedVideo.id]);
  const metaFile = path.join(store.paths.savedDir, savedVideo.id, "theme.json");
  const metaBefore = JSON.parse(await fs.readFile(metaFile, "utf8"));
  metaBefore.videoPositionSec = 42;
  metaBefore.videoPositionUpdatedAt = "2099-01-01T00:00:00.000Z";
  await fs.writeFile(metaFile, JSON.stringify(metaBefore));
  await importConfig(store, videoCfgDir, [savedVideo.id], true);
  const metaAfter = JSON.parse(await fs.readFile(metaFile, "utf8"));
  assert.equal(metaAfter.videoPositionSec, 12);
  assert.equal(metaAfter.videoPositionUpdatedAt, undefined);
});

test("manager applies healthy saved theme when active managed media is missing and preserves readable parts on rollback", async t => {
  const { temp, from, store, inspect } = await fixture(t);
  const posterPath = path.join(from, "晨光.png");
  const videoPath = path.join(temp, "active.mp4");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d70343156494431", "hex"));

  await store.commitImport({ type: "image", imagePath: posterPath });
  const healthy = await store.saveCurrentTheme("Healthy");
  await store.commitImport({ type: "video", imagePath: posterPath, videoPath });
  await fs.unlink(await store.activeVideoPath());

  // EACCES on remaining active poster must fail without leaving residual snap-* directories.
  const activePoster = await store.activeImagePath();
  const activePosterBytes = await fs.readFile(activePoster);
  const realCopyFile = fs.copyFile;
  const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  const copyMock = t.mock.method(fs, "copyFile", (src, dst, ...rest) => {
    if (String(src) === activePoster) return Promise.reject(eacces);
    return realCopyFile.call(fs, src, dst, ...rest);
  });
  await assert.rejects(
    changeLibrary(store, "codex", { revision: (await inspect()).view.revision, ids: [healthy.id], action: "apply" }),
    /EACCES/,
  );
  copyMock.mock.restore();
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);

  // Rollback after useSavedTheme succeeds preserves original video manifest and readable poster.
  const realRename = fs.rename;
  const healthyMeta = path.join(store.paths.savedDir, healthy.id, "theme.json");
  const renameMock = t.mock.method(fs, "rename", (src, dst, ...rest) => {
    if (String(dst) === healthyMeta) return Promise.reject(Object.assign(new Error("EIO: disk write"), { code: "EIO" }));
    return realRename.call(fs, src, dst, ...rest);
  });
  await assert.rejects(
    changeLibrary(store, "codex", { revision: (await inspect()).view.revision, ids: [healthy.id], action: "apply" }),
    /EIO/,
  );
  renameMock.mock.restore();
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);
  const rolledBack = await store.readActiveManifest();
  assert.equal(rolledBack.background?.type, "video");
  assert.deepEqual(await fs.readFile(await store.activeImagePath()), activePosterBytes);

  // Explicit apply of healthy saved theme succeeds cleanly with no residual snap-* directories.
  const applied = await changeLibrary(store, "codex", {
    revision: (await inspect()).view.revision,
    ids: [healthy.id],
    action: "apply",
  });
  assert.equal(applied.themes.find(item => item.id === healthy.id)?.current, true);
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);
  assert.equal((await store.readActiveManifest()).background?.type, "image");
});
test("audit: settings-only replace restores a video saved without a resume point", async t => {
  const { temp, from, store, inspect } = await fixture(t);
  const videoPath = path.join(temp, "sample.mp4");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex"));
  await store.commitImport({ type: "video", videoPath, imagePath: path.join(from, "晨光.png") });
  const { id } = await store.saveCurrentTheme("No resume point");
  const dir = path.join(temp, "config-no-progress");
  await exportConfig(await inspect(), dir, [id]);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, "config.json"))).items[0].videoPositionSec, undefined);
  const file = path.join(store.paths.savedDir, id, "theme.json");
  assert.equal((await store.updateSavedThemeVideoPosition(id, 42)).ok, true);
  assert.equal(await store.getSavedThemeVideoPosition(id), 42);
  await importConfig(store, dir, [id], true);
  const after = JSON.parse(await fs.readFile(file));
  assert.equal(after.videoPositionSec, undefined);
  assert.equal(after.videoPositionUpdatedAt, undefined);
  assert.equal((await store.loadSavedTheme(id)).videoPositionSec, null);
});

test("audit: re-confirming identical settings does not retain another whole-library backup", async t => {
  const { temp, store, ids, change, inspect } = await fixture(t);
  const dir = path.join(temp, "config-replay");
  await exportConfig(await inspect(), dir, [ids[0]]);
  await change({ action: "edit", ids: [ids[0]], patch: { favorite: true } });
  const snap = () => fs.readdir(store.paths.snapshotsDir).then(x => x.filter(id => id.startsWith("library-")).sort());
  const before = await snap();
  await importConfig(store, dir, [ids[0]], true);
  const first = await snap();
  assert.deepEqual(first, before);
  assert.equal((await inspect()).view.themes.find(r => r.id === ids[0]).favorite, false);
  await importConfig(store, dir, [ids[0]], true);
  assert.deepEqual(await snap(), first);
});

test("audit: post-commit snapshot cleanup failure must not report a committed apply as failed", async t => {
  const { ids, store, change, inspect } = await fixture(t);
  const old = await store.readActiveManifest();
  let committed = false;
  const apply = store.useSavedTheme.bind(store);
  t.mock.method(store, "useSavedTheme", async id => {
    const result = await apply(id);
    committed = true;
    return result;
  });
  const rm = fs.rm;
  t.mock.method(fs, "rm", (file, ...rest) => {
    if (committed && path.dirname(file) === store.paths.snapshotsDir && path.basename(file).startsWith("snap-"))
      throw Object.assign(new Error("EBUSY: temporary backup still in use"), { code: "EBUSY" });
    return rm.call(fs, file, ...rest);
  });
  let result, failure;
  try { result = await change({ action: "apply", ids: [ids[0]] }); } catch (err) { failure = err; }
  const active = await store.readActiveManifest();
  assert.ok(active.generation > old.generation);
  assert.equal((await inspect()).view.themes.find(x => x.current)?.id, ids[0]);
  assert.equal((await fs.readdir(store.paths.snapshotsDir)).filter(x => x.startsWith("snap-")).length, 1);
  assert.ifError(failure);
  assert.equal(result.cleanupPending, true);
  assert.equal(result.themes.find(x => x.current)?.id, ids[0]);
});

for (const host of ["cursor", "doubao", "doubaowork", "workbuddy"]) {
  test(host + " rejects an offline apply if a sibling cannot be restored on startup", async t => {
    const {temp, from} = await fixture(t);
    const store = openLibrary(host, temp);
    const good = {id:"good", name:"Good", path:path.join(from,"晨光.png"), type:"image"};
    // Invalid local image paths already fail synchronously during inspection.
    // Scenes bypass media probing, so verify the host's scene contract at commit.
    const bad = {id:"bad", name:"Lost", path:"", type:"scene"};
    for (const sibling of [bad, ...(host === "doubaowork" ? [] : [{...bad, path:"scene"}])]) {
      const body = JSON.stringify({themes:[good,sibling]});
      await fs.writeFile(store.stateFile, body);
      const {view} = await inspectLibrary(store,host);
      await assert.rejects(changeLibrary(store,host,{revision:view.revision, action:"apply", ids:["good"]}), /主题记录/);
      assert.equal(await fs.readFile(store.stateFile,"utf8"), body);
    }
  });
}
