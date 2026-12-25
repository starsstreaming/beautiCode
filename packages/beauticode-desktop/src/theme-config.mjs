import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  assertSafeBasename, BUNDLED_GALLERY_THEME_ID, isManifest, mutateLibrary,
  normalizeBackgroundEffects, normalizeVideoPositionSec,
} from "./theme-core.mjs";
import { themeIdKey } from "./theme-binding.mjs";

const MAX_CONFIG_BYTES = 262144;
const digest = items => createHash("sha256").update(JSON.stringify(items)).digest("hex");

async function lstatOrNull(target, options) {
  const op = options ? fs.lstat(target, options) : fs.lstat(target);
  return op.catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

function sameDirectory(a, b) {
  return BigInt(a.dev) === BigInt(b.dev) && BigInt(a.ino) === BigInt(b.ino);
}

async function assertRealDirectoryChain(dir) {
  const resolved = path.resolve(dir);
  let current = path.parse(resolved).root;
  for (const part of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await lstatOrNull(current);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  }
  return true;
}

async function readBoundedJson(file, message) {
  const info = await lstatOrNull(file);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_CONFIG_BYTES) {
    throw new Error(message);
  }
  const parsed = JSON.parse(await fs.readFile(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(message);
  return parsed;
}

function sanitize(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的主题属性。");
  const { id, name, type, favorite, tags, effects, videoPositionSec, lastUsedAt } = value;
  assertSafeBasename(id, "theme");
  if (typeof name !== "string" || !name.trim() || name.trim().length > 80 || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) ||
      !["image", "video"].includes(type) || typeof favorite !== "boolean" || !Array.isArray(tags) ||
      tags.length > 12 || tags.some(tag => typeof tag !== "string" || !tag.trim() || tag.length > 24 || /[\x00-\x1f\x7f/\\]/.test(tag))) {
    throw new Error("无效的主题属性。");
  }
  const item = { id, name: name.trim(), type, favorite, tags: [...new Set(tags.map(tag => tag.trim()))] };
  if (lastUsedAt != null && lastUsedAt !== "") {
    if (typeof lastUsedAt !== "string") throw new Error("无效的主题属性。");
    const parsed = new Date(lastUsedAt);
    if (Number.isNaN(parsed.getTime())) throw new Error("无效的主题属性。");
    item.lastUsedAt = parsed.toISOString();
  }
  if (type === "image" && effects) {
    item.effects = normalizeBackgroundEffects(effects);
    if (!item.effects) throw new Error("无效的特效。");
  }
  if (type === "video" && videoPositionSec != null) {
    item.videoPositionSec = normalizeVideoPositionSec(videoPositionSec);
    if (item.videoPositionSec == null) throw new Error("无效的进度。");
  }
  return item;
}

export async function exportConfig({ view, rows }, directory, ids) {
  const selected = view.themes.filter(theme => !theme.builtin && (!ids || ids.includes(theme.id)));
  if (!selected.length || (ids && selected.length !== ids.length)) throw new Error("请选择已有的用户主题。");
  const items = selected.map(theme => sanitize({ ...theme,
    effects: rows.find(row => theme.id === row.id).manifest.background.effects }));
  const doc = { schema: "beauticode.theme-config/v1", items, sha256: digest(items) };
  const dir = path.resolve(directory);
  if (!await assertRealDirectoryChain(path.dirname(dir))) throw new Error("无效的导出目录。");
  await fs.mkdir(dir, { mode: 0o700 });
  const dirStat = await fs.lstat(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("无效的导出目录。");
  const file = path.join(dir, "config.json");
  await fs.writeFile(file, JSON.stringify(doc, null, 2), { flag: "wx", mode: 0o600, flush: true });
  if (digest(JSON.parse(await fs.readFile(file, "utf8")).items) !== doc.sha256) throw new Error("校验失败。");
  return { version: 1, exported: items.length, media: false, sha256: doc.sha256 };
}

// Config archives never resolve a path on the sender's machine. Only update
// matching ids and types in the local library after explicit replacement.
export async function importConfig(store, directory, ids, confirm) {
  const resolvedDir = path.resolve(directory);
  if (!await assertRealDirectoryChain(resolvedDir)) throw new Error("无效的配置备份。");
  const file = path.join(resolvedDir, "config.json");
  const doc = await readBoundedJson(file, "无效的配置备份。");
  if (doc.schema !== "beauticode.theme-config/v1" || !Array.isArray(doc.items) || doc.items.length > 100 ||
      digest(doc.items) !== doc.sha256) throw new Error("备份版本或校验不符。");
  const allItems = doc.items.map(sanitize);
  if (new Set(allItems.map(item => themeIdKey(item.id))).size !== allItems.length) {
    throw new Error("主题选择无效。");
  }
  const selected = allItems.filter(item => !ids || ids.includes(item.id));
  if (ids && (new Set(ids.map(themeIdKey)).size !== ids.length || ids.length !== selected.length)) {
    throw new Error("主题选择无效。");
  }
  const bundled = new Set([BUNDLED_GALLERY_THEME_ID, ...(store.bundledThemes ?? []).map(t => t.id)].map(themeIdKey));

  async function plan(saved, write = false) {
    const savedInfo = await lstatOrNull(saved, { bigint: true });
    if (!savedInfo) throw new Error("请先恢复相同的媒体主题。");
    if (!savedInfo.isDirectory() || savedInfo.isSymbolicLink()) throw new Error("无效的主题目录。");
    const existing = await fs.readdir(saved);
    const items = [];
    let changed = false;
    for (const item of selected) {
      const { id, effects, ...changes } = item;
      if (!existing.includes(id) || bundled.has(themeIdKey(id))) throw new Error("请先恢复相同的媒体主题。");
      const dir = path.join(saved, id);
      const dirInfo = await lstatOrNull(dir);
      if (!dirInfo || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw new Error("无效的主题目录。");
      const meta = path.join(dir, "theme.json");
      const manifest = path.join(dir, "background.json");
      const original = await readBoundedJson(meta, "无效的主题目录。");
      const data = await readBoundedJson(manifest, "无效的主题目录。");
      if (!isManifest(data) || !data.background) throw new Error("无效的主题目录。");
      if (data.background.type !== item.type) throw new Error("主题类型已变化。");
      items.push({ id, name: item.name, action: "replace-settings" });
      const nextMeta = { ...original, ...changes };
      // In a v1 replacement an omitted resume point means no saved progress.
      if (item.type === "video") {
        if (!Object.hasOwn(changes, "videoPositionSec")) delete nextMeta.videoPositionSec;
        delete nextMeta.videoPositionUpdatedAt;
      }
      const priorManifest = JSON.stringify(data);
      data.background.effects = effects;
      const metaChanged = JSON.stringify(original) !== JSON.stringify(nextMeta);
      const manifestChanged = priorManifest !== JSON.stringify(data);
      changed ||= metaChanged || manifestChanged;
      if (write && metaChanged) await fs.writeFile(meta, JSON.stringify(nextMeta), { flush: true });
      if (write && manifestChanged) await fs.writeFile(manifest, JSON.stringify(data), { flush: true });
    }
    return { changed, result: { preview: !confirm, items } };
  }

  if (confirm) return store.withExclusiveMutation(async () => {
    await store.init();
    const { changed, result } = await plan(store.paths.savedDir);
    if (!changed) return result;
    return mutateLibrary(store, async staged => (await plan(staged, true)).result, { reuseMedia: true });
  });
  const pendingPath = store.paths.root ? path.join(store.paths.root, ".library-pending") : null;
  if (pendingPath && await lstatOrNull(pendingPath)) throw new Error("主题库需要恢复，请重新运行管理命令。");
  const savedBefore = await lstatOrNull(store.paths.savedDir, { bigint: true });
  if (!savedBefore) throw new Error("请先恢复相同的媒体主题。");
  if (!savedBefore.isDirectory() || savedBefore.isSymbolicLink()) throw new Error("无效的主题目录。");
  const { result } = await plan(store.paths.savedDir);
  const savedAfter = await lstatOrNull(store.paths.savedDir, { bigint: true });
  if (!savedAfter || !savedAfter.isDirectory() || savedAfter.isSymbolicLink() || !sameDirectory(savedBefore, savedAfter)) {
    throw new Error("主题库已变化，请重新预览。");
  }
  if (pendingPath && await lstatOrNull(pendingPath)) throw new Error("主题库需要恢复，请重新运行管理命令。");
  return result;
}
