import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { acquireFileLock, hostDataRoot } from "./theme-core.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export function desktopState(host, root, options = {}) {
  if (!["cursor", "doubao", "doubaowork", "workbuddy"].includes(host)) throw new Error("未知的客户端。");
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  let workbuddyDir;
  if (platform === "win32") {
    const appData = env.APPDATA || pathMod.join(home, "AppData", "Roaming");
    workbuddyDir = pathMod.join(appData, "beauticode");
  } else if (platform === "darwin") {
    workbuddyDir = pathMod.join(home, "Library", "Application Support", "beauticode");
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME && pathMod.isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : pathMod.join(home, ".config");
    workbuddyDir = pathMod.join(xdgConfig, "beauticode");
  }
  const resolvedRoot = root
    ? path.resolve(root)
    : (host === "workbuddy" ? workbuddyDir : hostDataRoot(host));
  const joiner = root ? path.join : pathMod.join;
  return {
    stateFile: joiner(resolvedRoot, "state.json"),
    paths: { root: resolvedRoot },
    runner: joiner(resolvedRoot, host === "workbuddy" ? "wb-runner.pid" : "runner.pid"),
  };
}

async function existing(file) {
  return fs.lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

export async function inspectState(store, host, checkMedia) {
  const { stateFile, paths } = store;
  const dir = await existing(paths.root);
  if (dir && !dir.isDirectory()) throw new Error("无效的宿主目录。");
  const info = await existing(stateFile);
  if (info && (!info.isFile() || info.size > 262144)) throw new Error("宿主配置无效。");
  const bytes = info ? await fs.readFile(stateFile) : Buffer.from("{}");
  const state = JSON.parse(bytes);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("宿主配置无效。");
  const items = state.themes ?? [];
  if (!Array.isArray(items) || items.length > 200) throw new Error("宿主主题列表无效。");
  const rows = [], themes = [], seen = new Set();
  const revision = hash(bytes);
  for (const item of items) {
    const { id, name, type, path: file } = item;
    if (!id || typeof id !== "string" || typeof name !== "string" || typeof file !== "string" ||
        seen.has(id) || !["image","video","scene"].includes(type)) throw new Error("宿主主题记录无效。");
    seen.add(id);
    const scene = type === "scene";
    const media = scene ? null : await checkMedia(type, file).catch(() => null);
    const missing = !media && !scene;
    const current = !state.cleared && state.activeThemeId === id && state.wallpaper === file;
    themes.push({ id, name, type, effects: scene, builtin: scene, local: !scene, current,
      savedAt: item.savedAt || "", lastUsedAt: item.lastUsedAt || "", favorite: item.favorite === true,
      tags: Array.isArray(item.tags) ? item.tags.filter(tag => typeof tag === "string") : [],
      bytes: media?.size ?? 0, missing, relinkable: missing, videoPositionSec: null,
      preview: media ? "./preview/" + rows.length + "?v=" + revision : null });
    rows.push({ id, file, meta: item, builtin: scene,
      manifest: { background: { type, source: { kind: "local", path: file } } } });
  }
  return { state, rows, view: { host, revision, themes } };
}

// Both stores refresh after their atomic commit. A failed refresh must not
// turn a successful write into a retryable rejection.
export async function refreshAfterCommit(inspect, remember) {
  try {
    return await remember(await inspect());
  } catch {
    return { committed: true, refreshFailed: true };
  }
}

// v1 guardian processes do not take the new manager's lock. Never edit their
// state while registered as active. Compare the on-disk revision again at commit.
export async function changeState(store, host, checkMedia, change, remember) {
  const { paths, runner, stateFile } = store;
  if (!(await existing(paths.root))?.isDirectory()) throw new Error("请先在客户端保存主题。");
  const idle = async () => {
    if (await existing(runner)) throw new Error("检测到守护记录，请先退出宿主并停用该宿主守护。");
  };
  await idle();
  const lock = await acquireFileLock(path.join(paths.root, ".manager.lock"));
  const tmp = stateFile + "." + randomUUID() + ".tmp";
  try {
    const initial = await inspectState(store, host, checkMedia);
    const before = JSON.stringify(initial.state);
    const result = await change(initial);
    const body = JSON.stringify(initial.state);
    // A successful apply must remain restorable by this host, including
    // unselected siblings. Keep inspection and repair of old data possible.
    if (initial.state.themes?.some(item => !item.path.trim() ||
        (item.type === "scene" && host !== "doubaowork"))) {
      throw new Error("宿主主题记录不完整，请先修复或移除失效条目。");
    }
    if (body === before) return remember ? remember(initial) : result;
    if (Buffer.byteLength(body) > 262144) throw new Error("配置超过宿主容量。");
    await fs.writeFile(tmp, body, { flag: "wx", mode: 0o600, flush: true });
    await idle();
    const currentInfo = await existing(stateFile);
    if (!currentInfo?.isFile() || currentInfo.isSymbolicLink() || currentInfo.size > 262144) {
      throw new Error("宿主配置无效。");
    }
    if (hash(await fs.readFile(stateFile)) !== initial.view.revision) throw new Error("宿主配置已变化，请刷新。");
    await fs.rename(tmp, stateFile);
    return remember ? await refreshAfterCommit(() => inspectState(store, host, checkMedia), remember) : result;
  } finally {
    try { await fs.rm(tmp, { force: true }); } finally { await lock.release(); }
  }
}
