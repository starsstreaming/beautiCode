import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertSafeBasename, mutateLibrary, normalizeBackgroundEffects, normalizeVideoPositionSec } from "./theme-core.mjs";

const digest = items => createHash("sha256").update(JSON.stringify(items)).digest("hex");

function sanitize(value) {
  const { id, name, type, favorite, tags, effects, videoPositionSec, lastUsedAt } = value;
  assertSafeBasename(id, "theme");
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
      !["image", "video"].includes(type) || typeof favorite !== "boolean" || !Array.isArray(tags) ||
      tags.length > 12 || tags.some(tag => typeof tag !== "string" || !tag.trim() || tag.length > 24 || /[\x00-\x1f/\\]/.test(tag))) {
    throw new Error("无效的主题属性。");
  }
  const item = { id, name, type, favorite, tags };
  if (lastUsedAt) item.lastUsedAt = new Date(lastUsedAt).toISOString();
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
  await fs.mkdir(dir, { mode: 0o700 });
  const file = path.join(dir, "config.json");
  await fs.writeFile(file, JSON.stringify(doc, null, 2), { flag: "wx", mode: 0o600, flush: true });
  if (digest(JSON.parse(await fs.readFile(file, "utf8")).items) !== doc.sha256) throw new Error("校验失败。");
  return { version: 1, exported: items.length, media: false, sha256: doc.sha256 };
}

// Config archives never resolve a path on the sender's machine. Only update
// matching ids and types in the local library after explicit replacement.
export async function importConfig(store, directory, ids, confirm) {
  const file = path.join(directory, "config.json");
  const info = await fs.lstat(file);
  if (!(await fs.lstat(directory)).isDirectory() || !info.isFile() || info.size > 262144) throw new Error("无效的配置备份。");
  const doc = JSON.parse(await fs.readFile(file, "utf8"));
  if (doc.schema !== "beauticode.theme-config/v1" || !Array.isArray(doc.items) || doc.items.length > 100 ||
      digest(doc.items) !== doc.sha256) throw new Error("备份版本或校验不符。");
  const selected = doc.items.map(sanitize).filter(item => !ids || ids.includes(item.id));
  if (new Set(selected.map(item => item.id.toLowerCase())).size !== selected.length ||
      (ids && ids.length !== selected.length)) throw new Error("主题选择无效。");
  async function plan(saved) {
    const existing = await fs.readdir(saved);
    const items = [];
    for (const item of selected) {
      const { id, effects, ...changes } = item;
      if (!existing.includes(id) || id === "builtin-gallery") throw new Error("请先恢复相同的媒体主题。");
      const dir = path.join(saved, id);
      const meta = path.join(dir, "theme.json");
      const manifest = path.join(dir, "background.json");
      if (!(await fs.lstat(dir)).isDirectory() || !(await fs.lstat(meta)).isFile() ||
          !(await fs.lstat(manifest)).isFile()) throw new Error("无效的主题目录。");
      const original = JSON.parse(await fs.readFile(meta, "utf8"));
      const data = JSON.parse(await fs.readFile(manifest, "utf8"));
      if (data.background.type !== item.type) throw new Error("主题类型已变化。");
      items.push({ id, name: item.name, action: "replace-settings" });
      if (confirm) {
        data.background.effects = effects;
        await fs.writeFile(meta, JSON.stringify({ ...original, ...changes }), { flush: true });
        await fs.writeFile(manifest, JSON.stringify(data), { flush: true });
      }
    }
    return { preview: !confirm, items };
  }
  return confirm ? mutateLibrary(store, plan) : plan(store.paths.savedDir);
}
