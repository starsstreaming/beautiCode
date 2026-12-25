import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { changeState, desktopState, inspectState, refreshAfterCommit } from "./theme-state.mjs";
import { activeGenerationFence, isGenerationFenced, themeIdKey } from "./theme-binding.mjs";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  BackgroundStore, assertSafeBasename, bundledGalleryThemeSpec, hostDataRoot, isManifest,
  isPathInsideRoot, mutateLibrary, normalizeVideoPositionSec, validateImageFile, validateVideoFile,
  resolveBackgroundImagePath, resolveBackgroundVideoPath, BUNDLED_GALLERY_THEME_ID,
} from "./theme-core.mjs";

export function openLibrary(host, root) {
  if (!["codex", "dsh"].includes(host)) return desktopState(host, root);
  const dsh = process.env.BEAUTICODE_DATA_ROOT || (!process.env.LOCALAPPDATA ? path.join(os.homedir(), ".beauticode") : undefined);
  const gallery = fileURLToPath(new URL("../runtime/workbuddy/assets/themes/internal-beyond/bg-canvas-4k.webp", import.meta.url));
  return new BackgroundStore({
    root: root || hostDataRoot(host, host === "dsh" ? dsh : undefined),
    bundledThemes: root ? [] : [bundledGalleryThemeSpec(gallery)],
  });
}

async function stat(file) {
  return fs.lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function directory(dir) {
  const info = await stat(dir);
  if (info && !info.isDirectory()) throw new Error("目录无效或为链接。");
  return !!info;
}

async function json(file) {
  const info = await stat(file);
  if (!info?.isFile() || info.size > 256 * 1024) throw new Error("主题配置缺失、过大或为链接。");
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function writeJson(file, value) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

export function checkMedia(type, file, mode = "fast") {
  if (typeof file !== "string" || !path.isAbsolute(file) || /^[\\/]{2}/.test(file)) throw new Error("仅支持本地媒体。");
  return type === "video" ? validateVideoFile(file, { mode }) : validateImageFile(file, { mode });
}

async function inspectMedia(type, file) {
  try {
    return await checkMedia(type, file);
  } catch {
    // Invalid media remains visible as an unavailable item in the library.
    return null;
  }
}

async function readThemeMeta(file, isolateCorruptMeta) {
  const info = await stat(file);
  if (!info?.isFile() || info.size === 0 || info.size > 256 * 1024) {
    if (isolateCorruptMeta) return null;
    throw new Error("主题配置缺失、过大或为链接。");
  }
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if (isolateCorruptMeta && error?.code === "ENOENT") return null;
    throw error;
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch (error) {
    if (isolateCorruptMeta && error instanceof SyntaxError) return null;
    throw error;
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || typeof meta.name !== "string") {
    if (isolateCorruptMeta) return null;
    throw new Error("主题名称无效。");
  }
  return meta;
}

async function readTheme(dir, id, { isolateCorruptMeta = false } = {}) {
  assertSafeBasename(id, "theme id");
  if (!await directory(dir)) throw new Error("主题已移除。");
  const manifest = await json(path.join(dir, "background.json"));
  if (!isManifest(manifest) || !manifest.background) throw new Error("主题配置无效。");
  const bg = manifest.background;
  for (const name of [bg.image, bg.video]) if (name != null) assertSafeBasename(name, "media");
  const meta = await readThemeMeta(path.join(dir, "theme.json"), isolateCorruptMeta);
  if (!meta) return null;
  const file = bg.type === "video" ? resolveBackgroundVideoPath(dir, bg) : resolveBackgroundImagePath(dir, bg);
  return { id, meta, manifest, file, dir };
}

// UI responses include neither filenames nor the contents of arbitrary metadata.
export async function inspectLibrary(store, host) {
  if (store.stateFile) return inspectState(store, host, checkMedia);
  const { root, activeDir, savedDir } = store.paths;
  const rows = [];
  const themes = [];
  const version = createHash("sha256");
  let active;
  let corruptCount = 0;
  if (await directory(root)) {
    if (await stat(path.join(root, ".library-pending"))) throw new Error("主题库需要恢复，请重新运行管理命令。");
    if (await directory(activeDir) && await stat(path.join(activeDir, "background.json"))) {
      active = await json(path.join(activeDir, "background.json"));
      if (!isManifest(active)) throw new Error("当前背景配置无效。");
      version.update(JSON.stringify(active));
    }
    if (await directory(savedDir)) {
      const ids = await fs.readdir(savedDir);
      if (ids.length > 512) throw new Error("主题数量超过读取限制。");
      const bundledIds = new Set([BUNDLED_GALLERY_THEME_ID, ...(store.bundledThemes ?? []).map(spec => spec.id)].map(themeIdKey));
      for (const id of ids.sort()) {
        if (bundledIds.has(themeIdKey(id))) continue;
        const row = await readTheme(path.join(savedDir, id), id, { isolateCorruptMeta: true });
        if (row) rows.push(row);
        else {
          corruptCount += 1;
          version.update(JSON.stringify(["corrupt", id]));
        }
      }
    }
  }
  for (const spec of store.bundledThemes) {
    if (await stat(spec.imagePath)) rows.unshift({ id: spec.id, builtin: true, file: spec.imagePath,
      meta: { name: spec.name }, manifest: { background: { type: "image", effects: spec.effects } } });
  }
  const saved = active?.background && !corruptCount
    ? rows.filter(row => !row.builtin && !isGenerationFenced(row.meta, active) &&
        row.meta.activeUpdatedAt === active.updatedAt &&
        row.meta.savedGeneration === active.generation)
      .sort((a, b) => Date.parse(b.meta.savedAt) - Date.parse(a.meta.savedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    : [];
  let current = corruptCount ? undefined : (saved[0]?.id ?? active?.savedThemeId);
  // Apply and rollback must use the same ownership decision as progress writes.
  if (current && !await store.isSavedThemeBoundToActive(current, active)) current = undefined;
  for (const [index, row] of rows.entries()) {
    const { id, meta, manifest, file, builtin } = row;
    const bg = manifest.background;
    const local = bg.source?.kind === "local";
    const media = await inspectMedia(bg.type, file);
    const poster = bg.type === "video" ? await inspectMedia("image", resolveBackgroundImagePath(row.dir, bg)) : null;
    // A managed poster cannot be repaired by redirecting a local video.
    const posterMissing = bg.type === "video" && !poster;
    const missing = !media || posterMissing;
    const relinkable = local && !media && !posterMissing;
    const bytes = (builtin || local ? 0 : media?.size ?? 0) + (poster?.size ?? 0);
    version.update(JSON.stringify([id, meta, manifest, media?.identity, poster?.identity]));
    const matches = current === id && active?.background?.type === bg.type &&
      (active.background.source?.kind ?? "managed") === (bg.source?.kind ?? "managed") &&
      (bg.source?.kind !== "local" || active.background.source?.path === bg.source.path);
    themes.push({ id, name: meta.name, type: bg.type, builtin: !!builtin, current: matches,
      favorite: meta.favorite === true, tags: Array.isArray(meta.tags) ? meta.tags.filter(tag => typeof tag === "string") : [],
      savedAt: meta.savedAt || "", lastUsedAt: matches ? active.updatedAt : meta.lastUsedAt || "",
      videoPositionSec: meta.videoPositionSec == null ? null : normalizeVideoPositionSec(meta.videoPositionSec),
      effects: !!bg.effects, local, bytes, missing, relinkable, preview: missing ? null : "./preview/" + index });
  }
  const revision = version.digest("hex");
  for (const theme of themes) if (theme.preview) theme.preview += "?v=" + revision;
  return { rows, view: { host, revision, themes, ...(corruptCount ? { corruptCount } : {}) } };
}

function edit(meta, patch) {
  if (!patch || !Object.keys(patch).length || Object.keys(patch).some(key => !["name","favorite","tags"].includes(key))) {
    throw new Error("未知的主题属性。");
  }
  if ("name" in patch) {
    if (typeof patch.name !== "string" || !patch.name.trim() || patch.name.trim().length > 80 ||
        /[<>:"/\\|?*\x00-\x1f\x7f]/.test(patch.name)) throw new Error("名称须为 1–80 个字符且不含路径符号。");
    meta.name = patch.name.trim();
  }
  if ("favorite" in patch) {
    if (typeof patch.favorite !== "boolean") throw new Error("收藏状态无效。");
    meta.favorite = patch.favorite;
  }
  if ("tags" in patch) {
    if (!Array.isArray(patch.tags) || patch.tags.length > 12 || patch.tags.some(tag =>
      typeof tag !== "string" || !tag.trim() || tag.length > 24 || /[\x00-\x1f\x7f/\\]/.test(tag))) throw new Error("最多 12 个标签，每个 1–24 字符。");
    meta.tags = [...new Set(patch.tags.map(tag => tag.trim()))];
  }
}

function select(rows, ids) {
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.length > rows.length) throw new Error("请选择有效的主题。");
  return ids.map(id => {
    const row = rows.find(item => item.id === id);
    if (!row) throw new Error("未找到选中的主题。");
    return row;
  });
}

function validateEditSelection(patch, count) {
  if (count > 1 && patch?.name != null) throw new Error("请单独重命名主题。");
  if (patch && Object.hasOwn(patch, "names")) {
    if (Object.keys(patch).length !== 1) throw new Error("批量重命名不可同时修改其他属性。");
    if (!Array.isArray(patch.names) || patch.names.length !== count) {
      throw new Error("名称列表不完整。");
    }
  }
}

function sameTags(a, b) {
  const left = a ?? [];
  const right = b ?? [];
  return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function metaChanged(before, after) {
  return before.name !== after.name ||
    (before.favorite ?? false) !== (after.favorite ?? false) ||
    !sameTags(before.tags, after.tags);
}

function planEdits(chosen, patch) {
  validateEditSelection(patch, chosen.length);
  const next = chosen.map((row, index) => {
    const draft = { ...row.meta };
    edit(draft, patch?.names ? { name: patch.names[index] } : patch);
    return draft;
  });
  return next.some((draft, index) => metaChanged(chosen[index].meta, draft)) ? next : null;
}

export async function changeLibrary(store, host, request, remember = result => result.view) {
  if (store.stateFile) return changeState(store, host, checkMedia, async ({ rows, view, state }) => {
    const { revision, action, ids, patch } = request;
    if (revision !== view.revision) throw new Error("主题库已更新，请刷新后重试。");
    const chosen = select(rows, ids);
    if (chosen.some(row => row.builtin)) throw new Error("请在原客户端管理动态项目。");
    if (action === "apply" && chosen.length === 1) {
      const [row] = chosen;
      await checkMedia(row.meta.type, row.file, "full");
      Object.assign(state, { activeThemeId: row.id, wallpaper: row.file, cleared: false });
      row.meta.lastUsedAt = new Date().toISOString();
    } else if (action === "edit") {
      const next = planEdits(chosen, patch);
      if (next) chosen.forEach((row, i) => Object.assign(row.meta, next[i]));
    } else if (action === "delete") {
      state.themes = state.themes.filter(item => !ids.includes(item.id));
      if (ids.includes(state.activeThemeId)) state.activeThemeId = null;
    } else throw new Error("不支持此操作。");
  }, remember);
  return store.withExclusiveMutation(async () => {
    await store.init();
    const { view, rows } = await inspectLibrary(store, host);
    const { revision, action, ids, patch } = request;
    if (revision !== view.revision) throw new Error("主题库已更新，请刷新后重试。");
    const chosen = select(rows, ids);
    let cleanupPending = false;
    if (action === "apply" && chosen.length === 1) {
      const [row] = chosen;
      if (view.themes.find(item => item.id === row.id)?.missing) throw new Error("请先修复媒体。");
      const before = await store.snapshot(view.themes.find(theme => theme.current)?.id ?? null);
      let retain = false;
      try {
        const { manifest } = await store.useSavedTheme(row.id);
        if (!row.builtin) await writeJson(path.join(row.dir, "theme.json"), { ...row.meta, lastUsedAt: manifest.updatedAt });
      } catch (error) {
        retain = true;
        const now = await store.readActiveManifest();
        if (now.generation !== before.manifest.generation) await store.restoreSnapshot(before);
        retain = false;
        throw error;
      } finally {
        if (!retain) {
          // The apply or rollback already finished. Keep its result, not a
          // retryable cleanup error, if e.g. a snapshot file is temporarily busy.
          try { await store.clearSnapshot(before); } catch { cleanupPending = true; }
        }
      }
    } else {
      if (!["delete","edit"].includes(action) || chosen.some(row => row.builtin)) throw new Error("不支持此操作。");
      const next = action === "edit" ? planEdits(chosen, patch) : null;
      if (action === "edit" && !next) return remember({ view, rows });
      await mutateLibrary(store, async staged => {
        for (const [index, row] of chosen.entries()) {
          const dir = path.join(staged, row.id);
          if (action === "delete") await fs.rm(dir, { recursive: true });
          else await writeJson(path.join(dir, "theme.json"), next[index]);
        }
      }, { reuseMedia: true });
    }
    const result = await refreshAfterCommit(() => inspectLibrary(store, host), remember);
    return cleanupPending ? { ...result, cleanupPending: true } : result;
  });
}

export async function relink(store, host, { ids, file, from, to, confirm }) {
  async function run(inspection) {
    const { rows, view, state } = inspection || await inspectLibrary(store, host);
    if (file ? from || to || ids?.length !== 1 : !from || !to) throw new Error("请指定单个文件或一对根目录。");
    const changes = [];
    for (const row of ids ? select(rows, ids) : rows) {
      const bg = row.manifest.background;
      const theme = view.themes.find(item => item.id === row.id);
      if (!theme.relinkable) {
        if (ids && theme.local && theme.missing) throw new Error("视频封面失效，请从备份恢复或重新导入。");
        if (ids) throw new Error("只重新关联失效的本地引用。");
        continue;
      }
      if (!file && !isPathInsideRoot(from, row.file)) continue;
      const target = file ? path.resolve(file) : path.resolve(to, path.relative(from, row.file));
      if (!file && !isPathInsideRoot(to, target)) throw new Error("映射超出目标根目录。");
      const media = await checkMedia(bg.type, target, "full");
      changes.push({ id: row.id, old: row.file, target, identity: media.identity,
        reapplyRequired: theme.current });
    }
    if (!changes.length) throw new Error("没有匹配的失效媒体。");
    if (confirm && state) {
      for (const item of changes) {
        const entry = state.themes.find(t => t.id === item.id);
        if ((await checkMedia(entry.type, item.target, "full")).identity !== item.identity) throw new Error("媒体已变化。");
        entry.path = item.target;
        if (state.activeThemeId === item.id && state.wallpaper === item.old) state.wallpaper = item.target;
        item.reapplyRequired = false;
      }
    } else if (confirm) await mutateLibrary(store, async staged => {
      const active = await store.readActiveManifest();
      for (const item of changes) {
        const dir = path.join(staged, item.id);
        const { manifest, meta, file } = await readTheme(dir, item.id);
        const bg = manifest.background;
        if (bg.source?.kind !== "local" || file !== item.old || await inspectMedia(bg.type, file)) {
          throw new Error("原媒体已变化，请重新预览。");
        }
        if (bg.type === "video") await checkMedia("image", resolveBackgroundImagePath(dir, bg), "full");
        if ((await checkMedia(bg.type, item.target, "full")).identity !== item.identity) throw new Error("媒体在操作期间发生了变化。");
        bg.source.path = item.target;
        await writeJson(path.join(dir, "background.json"), manifest);
        const fence = activeGenerationFence(active, item.id, meta);
        if (fence != null) {
          const nextMeta = { ...meta, minActiveGeneration: fence };
          delete nextMeta.savedGeneration;
          delete nextMeta.activeUpdatedAt;
          await writeJson(path.join(dir, "theme.json"), nextMeta);
        }
      }
    }, { reuseMedia: true });
    return { confirmed: !!confirm, changes };
  }
  if (!confirm) return run();
  return store.stateFile ? changeState(store, host, checkMedia, run) : store.withExclusiveMutation(run);
}
