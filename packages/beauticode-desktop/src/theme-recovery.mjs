import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  assertSafeBasename, BUNDLED_GALLERY_THEME_ID, isManifest,
  MANIFEST_NAME, mutateLibrary, SAVED_META_NAME,
} from "./theme-core.mjs";
import { activeGenerationFence } from "./theme-binding.mjs";

const idPattern = /^library-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_META_BYTES = 256 * 1024;
const key = id => id.normalize("NFC").toLowerCase();
const isMeta = name => name === SAVED_META_NAME || name === MANIFEST_NAME;

async function lstatOrNull(target, options) {
  const op = options ? fs.lstat(target, options) : fs.lstat(target);
  return op.catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function directory(target, required = true) {
  if (!target) {
    if (required) throw new Error("无效的备份目录。");
    return null;
  }
  const info = await lstatOrNull(target, { bigint: true });
  if (!info) {
    if (required) throw new Error("无效的备份目录。");
    return null;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("无效的备份目录。");
  return info;
}

function sameDirectory(a, b) {
  return BigInt(a.dev) === BigInt(b.dev) && BigInt(a.ino) === BigInt(b.ino);
}

function safeSize(size) {
  if (typeof size === "bigint") {
    if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("无效的快照文件。");
    return Number(size);
  }
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("无效的快照文件。");
  return size;
}

async function regularFile(target) {
  const info = await fs.lstat(target, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("无效的快照文件。");
  return { info, size: safeSize(info.size) };
}

async function openVerified(file, { expectedSize, maxSize } = {}) {
  const { info, size } = await regularFile(file);
  if (maxSize !== undefined && size > maxSize) throw new Error("快照配置过大。");
  if (expectedSize !== undefined && size !== expectedSize) throw new Error("快照已变化。");
  const handle = await fs.open(file, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameDirectory(opened, info) || safeSize(opened.size) !== size) {
      throw new Error("快照已变化。");
    }
    return { handle, info, size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readJsonObject(file) {
  const { handle, size } = await openVerified(file, { maxSize: MAX_META_BYTES });
  try {
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("快照已变化。");
      offset += bytesRead;
    }
    let value;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new Error("快照配置无效。");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("快照配置无效。");
    return { value, size, hash: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await handle.close();
  }
}

async function hash(file, expectedSize) {
  const { handle, size } = await openVerified(file, expectedSize !== undefined ? { expectedSize } : {});
  const limit = expectedSize ?? size;
  const data = createHash("sha256");
  let read = 0;
  try {
    for await (const bytes of handle.createReadStream({ autoClose: false })) {
      read += bytes.length;
      if (read > limit) throw new Error("快照已变化。");
      data.update(bytes);
    }
    if (read !== limit) throw new Error("快照已变化。");
    return data.digest("hex");
  } finally {
    await handle.close();
  }
}

async function copyVerified(src, target, expected) {
  const { handle: reader } = await openVerified(src, { expectedSize: expected.size });
  const digest = createHash("sha256");
  let written = 0;
  try {
    const writer = await fs.open(target, "wx");
    try {
      for await (const chunk of reader.createReadStream({ autoClose: false })) {
        if (written + chunk.length > expected.size) throw new Error("快照已变化。");
        digest.update(chunk);
        for (let offset = 0; offset < chunk.length;) {
          const { bytesWritten } = await writer.write(chunk, offset, chunk.length - offset, written);
          if (!bytesWritten) throw new Error("恢复校验失败。");
          offset += bytesWritten;
          written += bytesWritten;
        }
      }
    } finally {
      await writer.close();
    }
  } finally {
    await reader.close();
  }
  const actual = digest.digest("hex");
  if (written !== expected.size || actual !== expected.hash || await hash(target, expected.size) !== actual) {
    throw new Error("恢复校验失败。");
  }
}

async function matchesActiveMedia(activeDir, activeBg, restoredDir, restoredBg) {
  if (!activeBg || !restoredBg || activeBg.type !== restoredBg.type) return false;
  const activeKind = activeBg.source?.kind ?? "managed";
  const restoredKind = restoredBg.source?.kind ?? "managed";
  if (activeKind !== restoredKind) return false;
  if (activeKind === "local") {
    if (activeBg.source?.path !== restoredBg.source?.path) return false;
    if (activeBg.type !== "video") return true;
    // Compare managed poster inside activeDir and restoredDir; never read external local files.
    if (!activeBg.image || !restoredBg.image) return false;
    assertSafeBasename(activeBg.image, "media");
    assertSafeBasename(restoredBg.image, "media");
    try {
      return (await hash(path.join(activeDir, activeBg.image))) ===
        (await hash(path.join(restoredDir, restoredBg.image)));
    } catch {
      return false;
    }
  }
  const activePrimary = activeBg.source?.kind === "managed" ? activeBg.source.file : activeBg[activeBg.type];
  const restoredPrimary = restoredBg.source?.kind === "managed" ? restoredBg.source.file : restoredBg[restoredBg.type];
  const pairs = [[activePrimary, restoredPrimary]];
  if (activeBg.type === "video") pairs.push([activeBg.image, restoredBg.image]);
  for (const [aName, rName] of pairs) {
    if (!aName || !rName) return false;
    assertSafeBasename(aName, "media");
    assertSafeBasename(rName, "media");
    try {
      if ((await hash(path.join(activeDir, aName))) !== (await hash(path.join(restoredDir, rName)))) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function inspectSaved(saved, store) {
  const existing = new Set();
  let count = 0;
  let bytes = 0;
  const savedInfo = await directory(saved, true);
  const ids = await fs.readdir(saved);
  if (ids.length > store.maxSavedThemes) throw new Error("已保存主题数量超出上限。");
  for (const id of ids) {
    assertSafeBasename(id, "id");
    const dir = path.join(saved, id);
    await directory(dir, true);
    existing.add(key(id));
    count += 1;
    const files = await fs.readdir(dir);
    if (files.length > 32) throw new Error("现有主题目录文件过多。");
    for (const name of files) {
      assertSafeBasename(name, "file");
      const file = path.join(dir, name);
      if (isMeta(name)) await readJsonObject(file);
      else {
        const { size } = await regularFile(file);
        bytes += size;
        if (bytes > store.maxSavedBytes) throw new Error("已保存主题容量超出上限。");
      }
    }
  }
  return { existing, count, bytes, savedInfo };
}

async function inspectSnapshotTheme(dir) {
  const names = (await fs.readdir(dir)).sort();
  if (!names.includes(SAVED_META_NAME) || !names.includes(MANIFEST_NAME) || names.length > 32) {
    throw new Error("快照不完整。");
  }
  const files = [];
  let mediaBytes = 0;
  let meta, manifest;
  for (const name of names) {
    assertSafeBasename(name, "file");
    const file = path.join(dir, name);
    if (isMeta(name)) {
      const parsed = await readJsonObject(file);
      if (name === SAVED_META_NAME) meta = parsed.value;
      else manifest = parsed.value;
      files.push({ name, size: parsed.size, hash: parsed.hash });
    } else {
      const { size } = await regularFile(file);
      mediaBytes += size;
      files.push({ name, size });
    }
  }
  if (typeof meta?.name !== "string" || !meta.name.trim() || !isManifest(manifest) || !manifest.background) {
    throw new Error("快照配置无效。");
  }
  const bg = manifest.background;
  if (meta.type != null && meta.type !== bg.type) throw new Error("快照配置无效。");
  for (const ref of [bg.image, bg.video, bg.source?.kind === "managed" ? bg.source.file : null]) {
    if (ref == null) continue;
    assertSafeBasename(ref, "media");
    const found = files.find(entry => entry.name === ref);
    if (!found) throw new Error("快照不完整。");
    if (found.size <= 0) throw new Error("无效的快照文件。");
  }
  return { files, mediaBytes, meta, manifest };
}

async function snapshotThemeIds(dir, entries, bundled) {
  const ids = [];
  for (const id of entries) {
    try {
      assertSafeBasename(id, "id");
    } catch {
      continue;
    }
    if (bundled.has(key(id))) continue;
    const info = await lstatOrNull(path.join(dir, id)).catch(error => {
      if (error.code === "ENOTDIR") return null;
      throw error;
    });
    if (info?.isDirectory() && !info.isSymbolicLink()) ids.push(id);
  }
  return ids;
}

// This is an undo operation for a local deletion. It never imports external
// directories, replaces a live id, or follows a path from a manifest.
export async function recoverDeleted(store, { snapshot, ids, confirm = false } = {}) {
  const root = store?.paths?.snapshotsDir;
  if (!root) throw new Error("请从该宿主的配置备份中恢复。");
  if (typeof confirm !== "boolean") throw new Error("选择无效。");
  if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string"))) {
    throw new Error("选择无效。");
  }
  if (snapshot !== undefined && typeof snapshot !== "string") throw new Error("请选择本机快照。");
  if (snapshot === undefined && ids === undefined && !confirm) {
    await directory(root, true);
    const list = (await fs.readdir(root)).filter(name => idPattern.test(name));
    const backups = [];
    for (const name of list) {
      const info = await lstatOrNull(path.join(root, name));
      if (info && info.isDirectory() && !info.isSymbolicLink()) {
        backups.push({ snapshot: name, created: info.ctime.toISOString() });
      }
    }
    return backups.sort((a, b) => b.created.localeCompare(a.created));
  }
  if (!snapshot || !idPattern.test(snapshot)) throw new Error("请选择本机快照。");

  async function assertNoPendingJournal() {
    if (store.paths.root && await lstatOrNull(path.join(store.paths.root, ".library-pending"))) {
      throw new Error("主题库需要恢复，请重新运行管理命令。");
    }
  }

  async function plan() {
    await directory(root, true);
    const list = (await fs.readdir(root)).filter(name => idPattern.test(name));
    if (!list.includes(snapshot)) throw new Error("请选择本机快照。");
    const source = path.join(root, snapshot);
    await directory(source, true);
    const available = (await fs.readdir(source)).sort();
    if (available.length > 512) throw new Error("选择无效。");
    const seen = new Set();
    const bundled = new Set([BUNDLED_GALLERY_THEME_ID, ...(store.bundledThemes ?? []).map(t => t.id)].map(key));
    const selected = ids ?? await snapshotThemeIds(source, available, bundled);
    for (const id of selected) {
      assertSafeBasename(id, "id");
      const norm = key(id);
      if (seen.has(norm)) throw new Error("选择无效。");
      seen.add(norm);
      if (!available.includes(id) || bundled.has(norm)) throw new Error("快照没有此用户主题。");
    }
    const { existing, count: initialCount, bytes: initialBytes, savedInfo } = await inspectSaved(store.paths.savedDir, store);
    let count = initialCount;
    let bytes = initialBytes;
    const items = [];
    const restores = [];
    for (const id of selected) {
      const dir = path.join(source, id);
      await directory(dir, true);
      const keep = existing.has(key(id));
      items.push({ id, action: keep ? "keep" : "restore" });
      if (keep) continue;
      count += 1;
      if (count > store.maxSavedThemes) throw new Error("已保存主题数量超出上限。");
      const entry = await inspectSnapshotTheme(dir);
      bytes += entry.mediaBytes;
      if (bytes > store.maxSavedBytes) throw new Error("已保存主题容量超出上限。");
      restores.push({ id, dir, files: entry.files, meta: entry.meta, manifest: entry.manifest });
    }
    // Pin media bytes only for confirmation, after the whole selection
    // passes quota checks. A same-size rewrite during staging must abort.
    if (confirm) {
      for (const entry of restores) {
        for (const file of entry.files) {
          file.hash ??= await hash(path.join(entry.dir, file.name), file.size);
        }
      }
    }
    return { items, restores, savedInfo };
  }

  if (!confirm) {
    await assertNoPendingJournal();
    const savedBefore = await directory(store.paths.savedDir, true);
    const { items, savedInfo } = await plan();
    const savedAfter = await directory(store.paths.savedDir, true);
    if (!sameDirectory(savedBefore, savedInfo) || !sameDirectory(savedBefore, savedAfter)) {
      throw new Error("主题库已变化，请重新预览。");
    }
    await assertNoPendingJournal();
    return { preview: true, items };
  }
  return store.withExclusiveMutation(async () => {
    await store.init();
    const { items, restores } = await plan();
    if (!restores.length) return { preview: false, items };
    const active = await store.readActiveManifest();
    await mutateLibrary(store, async staged => {
      if (path.resolve(staged) === path.resolve(store.paths.savedDir)) throw new Error("无效的暂存目录。");
      for (const entry of restores) {
        const dest = path.join(staged, entry.id);
        await fs.mkdir(dest);
        for (const file of entry.files) {
          await copyVerified(path.join(entry.dir, file.name), path.join(dest, file.name), file);
        }
        const fence = activeGenerationFence(active, entry.id, entry.meta);
        if (fence != null && !(await matchesActiveMedia(store.paths.activeDir, active.background, dest, entry.manifest.background))) {
          const nextMeta = { ...entry.meta, minActiveGeneration: fence };
          delete nextMeta.savedGeneration;
          delete nextMeta.activeUpdatedAt;
          const bytes = JSON.stringify(nextMeta, null, 2) + "\n";
          await fs.writeFile(path.join(dest, SAVED_META_NAME), bytes, { mode: 0o600 });
        }
      }
    }, { reuseMedia: true });
    return { preview: false, items };
  });
}

/**
 * List restorable recovery snapshots with safe per-theme metadata summaries
 * for the in-app Control Center UI, without changing recoverDeleted()'s CLI contract.
 */
export async function listRecoverySnapshots(store) {
  const root = store?.paths?.snapshotsDir;
  if (!root) return [];
  const rootInfo = await directory(root, false);
  if (!rootInfo) return [];
  const backups = await recoverDeleted(store, {});
  const savedDir = store?.paths?.savedDir;
  const existingKeys = new Set();
  if (savedDir) {
    const savedInfo = await directory(savedDir, false);
    if (savedInfo) {
      for (const entry of await fs.readdir(savedDir).catch(() => [])) {
        existingKeys.add(key(entry));
      }
    }
  }
  const bundled = new Set([BUNDLED_GALLERY_THEME_ID, ...(store.bundledThemes ?? []).map(t => t.id)].map(key));
  const out = [];
  for (const item of backups) {
    const snapDir = path.join(root, item.snapshot);
    const snapInfo = await lstatOrNull(snapDir);
    if (!snapInfo?.isDirectory() || snapInfo.isSymbolicLink()) continue;
    const ids = (await fs.readdir(snapDir).catch(() => [])).sort().slice(0, 512);
    const themes = [];
    for (const id of await snapshotThemeIds(snapDir, ids, bundled)) {
      const themeDir = path.join(snapDir, id);
      let name = id;
      const metaPath = path.join(themeDir, SAVED_META_NAME);
      try {
        const metaInfo = await lstatOrNull(metaPath);
        if (metaInfo?.isFile() && !metaInfo.isSymbolicLink() && metaInfo.size > 0 && metaInfo.size <= MAX_META_BYTES) {
          const parsed = JSON.parse(await fs.readFile(metaPath, "utf8"));
          if (typeof parsed?.name === "string" && parsed.name.trim()) name = parsed.name.trim();
        }
      } catch {
        /* fallback to theme id */
      }
      themes.push({
        id,
        name,
        restorable: !existingKeys.has(key(id)),
      });
    }
    const restorableCount = themes.filter(t => t.restorable).length;
    out.push({
      snapshot: item.snapshot,
      created: item.created,
      count: themes.length,
      restorableCount,
      themes,
    });
  }
  return out;
}
