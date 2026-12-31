import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { BackgroundStore } from "./background-store.js";
import { SAVED_META_NAME } from "./constants.js";
import { mutateLibrary } from "./library-transaction.js";
import { assertSafeBasename } from "./media-validation.js";
import { type ControlCenterThemePatch, storeRootForHost } from "./control-center-contract.js";
import { safeLstat } from "./control-center-library.js";
import { VALID_THEME_TAG } from "./control-center-name.js";

export function validatePatch(patch: { name?: unknown; favorite?: unknown; tags?: unknown }): ControlCenterThemePatch {
  const out: ControlCenterThemePatch = {};
  if (patch.name !== undefined) {
    if (typeof patch.name !== "string") throw new Error("主题名称必须是文本。");
    const trimmed = patch.name.trim();
    if (!trimmed || trimmed.length > 80 || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(trimmed)) {
      throw new Error("名称须为 1–80 个字符且不含路径符号。");
    }
    out.name = trimmed;
  }
  if (patch.favorite !== undefined) {
    if (typeof patch.favorite !== "boolean") throw new Error("收藏状态必须是布尔值。");
    out.favorite = patch.favorite;
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.length > 12) {
      throw new Error("最多 12 个标签。");
    }
    if (patch.tags.some(tag => typeof tag !== "string" || !tag.trim() || !VALID_THEME_TAG.test(tag))) {
      throw new Error("标签须为 1–24 个字符，不能包含斜杠或控制字符。");
    }
    out.tags = [...new Set(patch.tags.map(tag => tag.trim()))];
  }
  if (Object.keys(out).length === 0) throw new Error("未提供需要修改的主题属性。");
  return out;
}

function sameTags(left: unknown, right: unknown): boolean {
  const a = Array.isArray(left) ? left.filter((v): v is string => typeof v === "string") : [];
  const b = Array.isArray(right) ? right.filter((v): v is string => typeof v === "string") : [];
  return a.length === b.length && a.every((tag, idx) => tag === b[idx]);
}

function metaChanged(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  return (
    before.name !== after.name ||
    (before.favorite === true) !== (after.favorite === true) ||
    !sameTags(before.tags, after.tags)
  );
}

async function readEditableThemeMeta(themeDir: string): Promise<Record<string, unknown>> {
  const themeStat = await safeLstat(themeDir);
  if (!themeStat?.isDirectory() || themeStat.isSymbolicLink()) {
    throw new Error("未找到需要编辑的主题。");
  }
  const metaFile = path.join(themeDir, SAVED_META_NAME);
  const metaStat = await safeLstat(metaFile);
  if (!metaStat?.isFile() || metaStat.isSymbolicLink() || metaStat.size <= 0 || metaStat.size > 256 * 1024) {
    throw new Error("未找到需要编辑的主题。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(metaFile, "utf8"));
  } catch {
    throw new Error("主题元数据已损坏。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).name !== "string") {
    throw new Error("主题元数据无效。");
  }
  return parsed as Record<string, unknown>;
}

async function writeThemeMetaAtomic(metaFile: string, meta: Record<string, unknown>): Promise<void> {
  const tmp = `${metaFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    await fsp.rename(tmp, metaFile);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function editBackgroundStoreThemeMeta(
  host: "codex" | "dsh",
  themeId: string,
  patch: ControlCenterThemePatch,
  options: { store?: BackgroundStore; root?: string } = {},
): Promise<void> {
  assertSafeBasename(themeId, "theme id");
  const root = options.store?.paths?.root || options.root || storeRootForHost(host);
  const rootStat = await safeLstat(root);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("未找到需要编辑的主题。");
  }
  const savedRoot = path.join(root, "saved");
  const pendingJournal = path.join(root, ".library-pending");
  const [savedStat, pendingStat] = await Promise.all([safeLstat(savedRoot), safeLstat(pendingJournal)]);
  if (!savedStat?.isDirectory() && !pendingStat?.isDirectory()) {
    throw new Error("未找到需要编辑的主题。");
  }

  const store = options.store ?? new BackgroundStore({ root });
  await store.withExclusiveMutation(async () => {
    await store.init();
    const currentDir = path.join(store.paths.savedDir, themeId);
    const currentMeta = await readEditableThemeMeta(currentDir);
    const planned = { ...currentMeta, ...patch };
    if (!metaChanged(currentMeta, planned)) return;

    await mutateLibrary(store, async (stagedDir) => {
      const stagedThemeDir = path.join(stagedDir, themeId);
      const stagedMeta = await readEditableThemeMeta(stagedThemeDir);
      const next = { ...stagedMeta, ...patch };
      await writeThemeMetaAtomic(path.join(stagedThemeDir, SAVED_META_NAME), next);
    }, {reuseMedia: true});
  });
}
