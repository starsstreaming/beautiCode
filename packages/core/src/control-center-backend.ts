import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BackgroundStore, isManifest } from "./background-store.js";
import { SAVED_META_NAME } from "./constants.js";
import { toChineseErrorMessage } from "./error-message.js";
import { mutateLibrary } from "./library-transaction.js";
import { resolveBackgroundImagePath, resolveBackgroundVideoPath } from "./media-source.js";
import { assertSafeBasename, validateImageFile, validateVideoFile } from "./media-validation.js";
import { hostDataRoot } from "./paths.js";
import { isSafeSkinId } from "./skin-catalog.js";
import type { ControlCenterHostId } from "./control-center-modal.js";

const ALL_HOSTS: readonly ControlCenterHostId[] = [
  "codex",
  "workbuddy",
  "cursor",
  "doubao",
  "doubaowork",
  "dsh",
];

const HOST_LABELS: Record<ControlCenterHostId, string> = {
  codex: "Codex",
  dsh: "DSH",
  workbuddy: "WorkBuddy",
  cursor: "Cursor",
  doubao: "豆包",
  doubaowork: "DoubaoWork",
};

const MAX_INLINE_PREVIEW_BYTES = 120 * 1024;
const SELECTION_TTL_MS = 5 * 60 * 1000;
const ONLINE_TIMEOUT_MS = 30_000;
const ONLINE_INSTALL_TIMEOUT_MS = 180_000;
export const CONTROL_CENTER_MAX_PAYLOAD_BYTES = 65_536;

export function sanitizeControlCenterError(raw: unknown, fallback = "控制中心操作失败。"): string {
  const translated = toChineseErrorMessage(raw instanceof Error ? raw.message : String(raw ?? "")).trim();
  if (!translated) return fallback;
  const firstLine = translated.split(/\r?\n/, 1)[0]?.trim() || "";
  if (!firstLine) return fallback;
  // Strip accidental absolute Windows/POSIX paths, file URLs, or bearer/token secrets.
  const scrubbed = firstLine
    .replace(/file:\/\/\/\S+/gi, "[已隐藏路径]")
    .replace(/(?:[A-Za-z]:\\|\\\\[^\s\\]+\\)[^\s"'<>|]+/g, "[已隐藏路径]")
    .replace(/(?:\/(?:Users|home|var|tmp|etc|opt|Applications|private|Volumes)\/[^\s"'<>|]+)/g, "[已隐藏路径]")
    .replace(/\b(?:Bearer|token|secret|apikey|api_key|password)\s*[=:]\s*\S+/gi, "[已脱敏]")
    .slice(0, 240)
    .trim();
  return scrubbed || fallback;
}

export function parseControlCenterBindingPayload(
  rawPayload: unknown,
): { id: string; request: Record<string, unknown> } | null {
  if (typeof rawPayload !== "string") return null;
  if (Buffer.byteLength(rawPayload, "utf8") > CONTROL_CENTER_MAX_PAYLOAD_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const req = parsed as Record<string, unknown>;
  const id = typeof req.id === "string" ? req.id.trim() : "";
  if (!id || id.length > 128) return null;
  return { id, request: req };
}

export function finalizeControlCenterBindingResult(
  reply: unknown,
): { ok: boolean; payload: Record<string, unknown> } {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    return { ok: false, payload: { ok: false, error: "控制中心返回了无效结果。" } };
  }
  const obj = { ...(reply as Record<string, unknown>) };
  const ok = obj.ok !== false;
  if (!ok) {
    obj.ok = false;
    obj.error = sanitizeControlCenterError(obj.error ?? obj.message, "控制中心操作失败。");
    if (typeof obj.message === "string" && obj.message.trim()) {
      obj.message = sanitizeControlCenterError(obj.message, String(obj.error));
    }
  }
  return { ok, payload: obj };
}

export interface ControlCenterThemeItem {
  id: string;
  host: ControlCenterHostId;
  hostLabel: string;
  name: string;
  type: "image" | "video" | "scene";
  current: boolean;
  builtin: boolean;
  local: boolean;
  favorite: boolean;
  tags: string[];
  savedAt: string;
  lastUsedAt: string;
  bytes: number;
  missing: boolean;
  relinkable: boolean;
  hasPreview: boolean;
  previewKey: string;
  previewVersion?: string;
  fileHint?: string;
}

export interface ControlCenterLiveTheme {
  id: string;
  name: string;
  type: "image" | "video" | "scene";
  path?: string;
  current?: boolean;
  builtin?: boolean;
  local?: boolean;
  favorite?: boolean;
  tags?: string[];
  savedAt?: string;
  lastUsedAt?: string;
}

export interface ControlCenterApplyInput {
  themeId?: string;
  sourceHost?: ControlCenterHostId;
  filePath?: string;
  mediaType?: "image" | "video";
  name?: string;
}

export interface ControlCenterThemePatch {
  name?: string;
  favorite?: boolean;
  tags?: string[];
}

export interface ControlCenterHostAdapter {
  host: ControlCenterHostId;
  desktopSrcDir?: string;
  /** Optional host-owned BackgroundStore for Codex/DSH so metadata edits serialize on the same store lock & write chain. */
  store?: BackgroundStore;
  /** Optional host data root override for testing or custom data roots (e.g. DSH --data-root). */
  dataRoot?: string;
  applyCurrentHostTheme: (
    input: ControlCenterApplyInput,
  ) => Promise<{ ok: boolean; message?: string; error?: string; starInvitation?: boolean }>;
  clearBackground: () => Promise<{ ok: boolean; message?: string; error?: string }>;
  pickMedia?: (
    kind: "image" | "video",
  ) => Promise<{ cancelled: true } | { cancelled?: false; path: string; name?: string }>;
  importLocalMedia?: (input: {
    kind: "image" | "video";
    filePath: string;
    themeName: string;
  }) => Promise<{ ok: boolean; message?: string; error?: string; starInvitation?: boolean }>;
  deleteCurrentHostTheme?: (
    themeId: string,
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  editCurrentHostTheme?: (
    themeId: string,
    patch: ControlCenterThemePatch,
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  relinkCurrentHostTheme?: (
    themeId: string,
    filePath: string,
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  listCurrentHostThemes?: () => Promise<ControlCenterLiveTheme[] | null>;
  attachPreviewFile?: (filePath: string, inputId: string) => Promise<boolean>;
  onlineCatalog?: (
    query: { q?: string; type?: string },
    signal: AbortSignal,
  ) => Promise<{ ok?: boolean; skins?: unknown[]; url?: string; error?: string }>;
  onlineInstall?: (
    skinId: string,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; message?: string; error?: string; starInvitation?: boolean }>;
  onlineInstallTimeoutMs?: number;
  /** Optional injectable doctor runner for testing forced/concurrent doctor execution. */
  runDoctorCli?: () => Promise<Record<string, unknown>>;
  /** Optional injectable detached spawn for testing spawn failure handling. */
  spawnDetached?: typeof spawn;
  /** Optional injectable desktop module loader for testing transient failure retry & deduplication. */
  loadDesktopModules?: () => Promise<DesktopModules | null>;
}

interface InternalThemeRow {
  item: ControlCenterThemeItem;
  mediaPath: string | null;
  previewPath: string | null;
  savedDir?: string;
}

function isHostId(value: unknown): value is ControlCenterHostId {
  return typeof value === "string" && (ALL_HOSTS as readonly string[]).includes(value);
}

function localBeautiCodeRoot(): string {
  if (process.platform === "linux") {
    const xdg = process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
      ? process.env.XDG_DATA_HOME
      : path.join(os.homedir(), ".local", "share");
    return path.join(xdg, "beautiCode");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "beautiCode");
  }
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "beautiCode");
}

function stateFileForHost(host: ControlCenterHostId): string {
  if (host === "workbuddy") {
    const config = process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
          ? process.env.XDG_CONFIG_HOME
          : path.join(os.homedir(), ".config");
    return path.join(config, "beauticode", "state.json");
  }
  return path.join(hostDataRoot(host), "state.json");
}

function storeRootForHost(host: "codex" | "dsh"): string {
  if (host === "dsh") {
    const dshEnv = process.env.BEAUTICODE_DATA_ROOT ||
      (!process.env.LOCALAPPDATA ? path.join(os.homedir(), ".beauticode") : undefined);
    return hostDataRoot("dsh", dshEnv);
  }
  return hostDataRoot("codex");
}

async function safeLstat(file: string): Promise<fs.Stats | null> {
  return fsp.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
}

async function safeJson(file: string): Promise<Record<string, unknown> | null> {
  const info = await safeLstat(file);
  if (!info || !info.isFile() || info.size <= 0 || info.size > 262_144) return null;
  try {
    const parsed = JSON.parse(await fsp.readFile(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function inspectMediaSafe(type: "image" | "video", filePath: string | null) {
  if (!filePath || !path.isAbsolute(filePath) || /^[\\/]{2}/.test(filePath)) return null;
  try {
    return type === "video"
      ? await validateVideoFile(filePath, { mode: "fast" })
      : await validateImageFile(filePath, { mode: "fast" });
  } catch {
    return null;
  }
}

function computePreviewVersion(
  previewPath: string | null,
  size: number,
  mtimeMs?: number,
): string | undefined {
  if (!previewPath) return undefined;
  const pathDigest = crypto.createHash("sha256").update(path.resolve(previewPath)).digest("hex").slice(0, 12);
  const stamp = Number.isFinite(mtimeMs) ? String(Math.trunc(Number(mtimeMs))) : "0";
  return `${pathDigest}:${size}:${stamp}`;
}

async function readBackgroundStoreRows(host: "codex" | "dsh", rootOverride?: string): Promise<InternalThemeRow[]> {
  const root = rootOverride || storeRootForHost(host);
  const activeFile = path.join(root, "active", "background.json");
  const savedDir = path.join(root, "saved");
  const activeRaw = await safeJson(activeFile);
  const active = activeRaw && isManifest(activeRaw) ? activeRaw : null;
  const owner = active ? await new BackgroundStore({root}).boundSavedThemeId(active) : null;
  const rows: InternalThemeRow[] = [];

  const savedInfo = await safeLstat(savedDir);
  if (!savedInfo?.isDirectory()) return rows;
  const ids = (await fsp.readdir(savedDir).catch(() => [])).sort().slice(0, 512);

  for (const id of ids) {
    try {
      assertSafeBasename(id, "theme id");
    } catch {
      continue;
    }
    const dir = path.join(savedDir, id);
    const dirInfo = await safeLstat(dir);
    if (!dirInfo?.isDirectory()) continue;
    const manifestRaw = await safeJson(path.join(dir, "background.json"));
    const meta = await safeJson(path.join(dir, SAVED_META_NAME));
    if (!manifestRaw || !isManifest(manifestRaw) || !manifestRaw.background || !meta || typeof meta.name !== "string") {
      continue;
    }
    const bg = manifestRaw.background;
    const mediaPath = bg.type === "video"
      ? resolveBackgroundVideoPath(dir, bg)
      : resolveBackgroundImagePath(dir, bg);
    const posterPath = bg.type === "video"
      ? resolveBackgroundImagePath(dir, bg)
      : mediaPath;
    const media = await inspectMediaSafe(bg.type, mediaPath);
    const poster = bg.type === "video"
      ? await inspectMediaSafe("image", posterPath)
      : media;
    const local = bg.source?.kind === "local";
    const missing = !media || (bg.type === "video" && !poster);
    const relinkable = local && !media && (bg.type !== "video" || Boolean(poster));
    const current = Boolean(
      active?.background &&
      owner === id &&
      active.background.type === bg.type,
    );
    const validPreview = poster && poster.size > 128 ? posterPath : null;
    const previewStat = validPreview ? await safeLstat(validPreview).catch(() => null) : null;
    const previewVersion = validPreview
      ? computePreviewVersion(validPreview, poster?.size ?? 0, previewStat?.mtimeMs)
      : undefined;
    rows.push({
      mediaPath,
      previewPath: validPreview,
      savedDir: dir,
      item: {
        id,
        host,
        hostLabel: HOST_LABELS[host],
        name: meta.name,
        type: bg.type,
        current,
        builtin: false,
        local,
        favorite: meta.favorite === true,
        tags: Array.isArray(meta.tags)
          ? meta.tags.filter((tag): tag is string => typeof tag === "string")
          : [],
        savedAt: typeof meta.savedAt === "string" ? meta.savedAt : "",
        lastUsedAt: current && active?.updatedAt
          ? active.updatedAt
          : typeof meta.lastUsedAt === "string" ? meta.lastUsedAt : "",
        bytes: (media?.size ?? 0) + (bg.type === "video" ? (poster?.size ?? 0) : 0),
        missing,
        relinkable,
        hasPreview: Boolean(validPreview),
        previewKey: `${host}:${id}`,
        ...(previewVersion ? { previewVersion } : {}),
        ...(mediaPath ? { fileHint: path.basename(mediaPath) } : {}),
      },
    });
  }
  return rows;
}

async function readStateHostRows(
  host: "workbuddy" | "cursor" | "doubao" | "doubaowork",
  liveThemes?: ControlCenterLiveTheme[] | null,
): Promise<InternalThemeRow[]> {
  const rows: InternalThemeRow[] = [];
  let items: ControlCenterLiveTheme[] = [];
  if (Array.isArray(liveThemes)) {
    items = liveThemes;
  } else {
    const state = await safeJson(stateFileForHost(host));
    if (!state || !Array.isArray(state.themes)) return rows;
    const activeId = typeof state.activeThemeId === "string" ? state.activeThemeId : null;
    const wallpaper = typeof state.wallpaper === "string" ? state.wallpaper : null;
    const cleared = state.cleared === true;
    for (const raw of state.themes.slice(0, 200)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      if (
        typeof rec.id !== "string" ||
        typeof rec.name !== "string" ||
        (rec.type !== "image" && rec.type !== "video" && rec.type !== "scene")
      ) {
        continue;
      }
      const file = typeof rec.path === "string" ? rec.path : undefined;
      items.push({
        id: rec.id,
        name: rec.name,
        type: rec.type,
        ...(file ? { path: file } : {}),
        current: !cleared && activeId === rec.id && (!file || wallpaper === file),
        builtin: rec.type === "scene",
        local: rec.type !== "scene",
        favorite: rec.favorite === true,
        tags: Array.isArray(rec.tags)
          ? rec.tags.filter((tag): tag is string => typeof tag === "string")
          : [],
        savedAt: typeof rec.savedAt === "string" ? rec.savedAt : "",
        lastUsedAt: typeof rec.lastUsedAt === "string" ? rec.lastUsedAt : "",
      });
    }
  }

  for (const item of items) {
    const scene = item.type === "scene";
    const filePath = item.path ?? null;
    const media = scene || !filePath
      ? null
      : await inspectMediaSafe(item.type === "video" ? "video" : "image", filePath);
    const missing = !scene && !media;
    const previewPath = item.type === "image" && media ? filePath : null;
    const previewStat = previewPath ? await safeLstat(previewPath).catch(() => null) : null;
    const previewVersion = previewPath
      ? computePreviewVersion(previewPath, media?.size ?? 0, previewStat?.mtimeMs)
      : undefined;
    rows.push({
      mediaPath: filePath,
      previewPath,
      item: {
        id: item.id,
        host,
        hostLabel: HOST_LABELS[host],
        name: item.name,
        type: item.type,
        current: Boolean(item.current),
        builtin: Boolean(item.builtin || scene),
        local: item.local ?? !scene,
        favorite: Boolean(item.favorite),
        tags: Array.isArray(item.tags) ? item.tags : [],
        savedAt: item.savedAt || "",
        lastUsedAt: item.lastUsedAt || "",
        bytes: media?.size ?? 0,
        missing,
        relinkable: missing && !scene,
        hasPreview: Boolean(previewPath),
        previewKey: `${host}:${item.id}`,
        ...(previewVersion ? { previewVersion } : {}),
        ...(filePath ? { fileHint: path.basename(filePath) } : {}),
      },
    });
  }
  return rows;
}

async function readHostRows(
  host: ControlCenterHostId,
  liveThemes?: ControlCenterLiveTheme[] | null,
  rootOverride?: string,
): Promise<InternalThemeRow[]> {
  if (host === "codex" || host === "dsh") {
    const diskRows = await readBackgroundStoreRows(host, rootOverride);
    if (!Array.isArray(liveThemes) || liveThemes.length === 0) return diskRows;
    const seen = new Set(diskRows.map((row) => row.item.id));
    const hasAuthoritativeCurrent = liveThemes.some((live) => typeof live.current === "boolean");
    if (hasAuthoritativeCurrent) {
      for (const row of diskRows) row.item.current = false;
    }
    for (const live of liveThemes) {
      if (seen.has(live.id)) {
        const existing = diskRows.find((r) => r.item.id === live.id);
        if (existing) {
          if (typeof live.current === "boolean") existing.item.current = live.current;
          if (typeof live.name === "string" && live.name) existing.item.name = live.name;
        }
        continue;
      }
      diskRows.unshift({
        mediaPath: live.path ?? null,
        previewPath: live.type === "image" ? (live.path ?? null) : null,
        item: {
          id: live.id,
          host,
          hostLabel: HOST_LABELS[host],
          name: live.name,
          type: live.type,
          current: Boolean(live.current),
          builtin: Boolean(live.builtin),
          local: Boolean(live.local),
          favorite: Boolean(live.favorite),
          tags: Array.isArray(live.tags) ? live.tags : [],
          savedAt: live.savedAt || "",
          lastUsedAt: live.lastUsedAt || "",
          bytes: 0,
          missing: false,
          relinkable: false,
          hasPreview: Boolean(live.type === "image" && live.path),
          previewKey: `${host}:${live.id}`,
        },
      });
    }
    return diskRows;
  }
  return readStateHostRows(host, liveThemes);
}

function validatePatch(patch: ControlCenterThemePatch): ControlCenterThemePatch {
  const out: ControlCenterThemePatch = {};
  if (patch.name !== undefined) {
    const trimmed = String(patch.name).trim();
    if (!trimmed || trimmed.length > 80 || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(trimmed)) {
      throw new Error("名称须为 1–80 个字符且不含路径符号。");
    }
    out.name = trimmed;
  }
  if (patch.favorite !== undefined) {
    out.favorite = Boolean(patch.favorite);
  }
  if (patch.tags !== undefined) {
    if (!Array.isArray(patch.tags) || patch.tags.length > 12) {
      throw new Error("最多 12 个标签。");
    }
    const clean = patch.tags
      .map((tag) => String(tag).trim())
      .filter((tag) => tag.length > 0 && tag.length <= 24 && !/[\x00-\x1f\x7f/\\]/.test(tag));
    out.tags = [...new Set(clean)];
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

async function editBackgroundStoreThemeMeta(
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

export function resolveDesktopCliBin(
  srcDir: string | null,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!srcDir) return null;
  const pkgRoot = path.resolve(srcDir, "..");
  const candidates = platform === "linux"
    ? [
        path.join(pkgRoot, "bin", "beauticode-linux.mjs"),
        path.resolve(pkgRoot, "..", "beauticode-linux", "bin", "beauticode-linux.mjs"),
        path.join(pkgRoot, "bin", "beauticode-desktop.mjs"),
      ]
    : [
        path.join(pkgRoot, "bin", "beauticode-desktop.mjs"),
        path.join(pkgRoot, "bin", "beauticode-linux.mjs"),
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveDesktopPackageSrcDir(explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit && path.isAbsolute(explicit) && !/^[\\/]{2}/.test(explicit)) candidates.push(explicit);

  // Prefer the current package / workspace tree ahead of any persisted pointer
  // so staged packages and fresh versions never accidentally load an older build.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    candidates.push(path.join(dir, "src"));
    candidates.push(path.join(dir, "packages", "beauticode-desktop", "src"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const envRoot = process.env.BEAUTICODE_DESKTOP_PACKAGE_ROOT;
  if (envRoot && path.isAbsolute(envRoot) && !/^[\\/]{2}/.test(envRoot)) {
    candidates.push(path.join(envRoot, "src"));
    candidates.push(envRoot);
  }

  try {
    const rootDir = localBeautiCodeRoot();
    const ccDir = path.join(rootDir, "control-center");
    const pointerPath = path.join(ccDir, "package.json");
    const rootStat = fs.lstatSync(rootDir);
    const dirStat = fs.lstatSync(ccDir);
    const st = fs.lstatSync(pointerPath);
    if (
      rootStat.isDirectory() &&
      !rootStat.isSymbolicLink() &&
      dirStat.isDirectory() &&
      !dirStat.isSymbolicLink() &&
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.size > 0 &&
      st.size <= 65_536
    ) {
      const parsed = JSON.parse(fs.readFileSync(pointerPath, "utf8")) as { schema?: unknown; srcDir?: unknown };
      if (
        parsed.schema === "beauticode.control-center-package/v1" &&
        typeof parsed.srcDir === "string" &&
        path.isAbsolute(parsed.srcDir) &&
        !/^[\\/]{2}/.test(parsed.srcDir)
      ) {
        candidates.push(parsed.srcDir);
      }
    }
  } catch { /* ignore */ }

  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "index.mjs")) &&
      fs.existsSync(path.join(candidate, "control-actions.mjs"))
    ) {
      return candidate;
    }
  }
  return null;
}

interface DesktopModules {
  runDoctor: (host?: string) => Promise<Record<string, unknown>>;
  formatDoctor: (report: Record<string, unknown>, format?: string) => string;
  executeRepairAction: (request: Record<string, unknown>, deps?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openLibrary: (host: string, root?: string) => unknown;
  relink: (store: unknown, host: string, opts: Record<string, unknown>) => Promise<unknown>;
  recoverDeleted: (store: unknown, opts: Record<string, unknown>) => Promise<unknown>;
  listRecoverySnapshots?: (store: unknown) => Promise<unknown[]>;
}

async function loadDesktopModules(explicitSrcDir?: string): Promise<DesktopModules | null> {
  const srcDir = resolveDesktopPackageSrcDir(explicitSrcDir);
  if (!srcDir) return null;
  const [indexMod, actionsMod, libMod, recoveryMod] = await Promise.all([
    import(pathToFileURL(path.join(srcDir, "index.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "control-actions.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "theme-library.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "theme-recovery.mjs")).href),
  ]);
  return {
    runDoctor: indexMod.runDoctor,
    formatDoctor: indexMod.formatDoctor,
    executeRepairAction: actionsMod.executeRepairAction,
    openLibrary: libMod.openLibrary,
    relink: libMod.relink,
    recoverDeleted: recoveryMod.recoverDeleted,
    listRecoverySnapshots: typeof recoveryMod.listRecoverySnapshots === "function"
      ? recoveryMod.listRecoverySnapshots
      : undefined,
  };
}

const statePreviewIndexCache = new Map<
  string,
  { mtimeMs: number; size: number; byId: Map<string, string | null> }
>();

async function lookupStateHostPreviewPath(
  host: "workbuddy" | "cursor" | "doubao" | "doubaowork",
  themeId: string,
  liveThemes?: ControlCenterLiveTheme[] | null,
): Promise<string | null> {
  if (Array.isArray(liveThemes)) {
    const live = liveThemes.find((item) => item.id === themeId);
    return live && live.type === "image" && typeof live.path === "string" ? live.path : null;
  }
  const statePath = stateFileForHost(host);
  const info = await safeLstat(statePath);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 262_144) {
    statePreviewIndexCache.delete(statePath);
    return null;
  }
  const cached = statePreviewIndexCache.get(statePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.byId.get(themeId) ?? null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(statePath, "utf8"));
  } catch {
    statePreviewIndexCache.delete(statePath);
    return null;
  }
  const state = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  const byId = new Map<string, string | null>();
  if (state && Array.isArray(state.themes)) {
    for (const raw of state.themes.slice(0, 200)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.id !== "string") continue;
      byId.set(rec.id, rec.type === "image" && typeof rec.path === "string" ? rec.path : null);
    }
  }
  statePreviewIndexCache.set(statePath, { mtimeMs: info.mtimeMs, size: info.size, byId });
  return byId.get(themeId) ?? null;
}

async function lookupBackgroundStorePreviewPath(
  host: "codex" | "dsh",
  themeId: string,
  liveThemes?: ControlCenterLiveTheme[] | null,
  rootOverride?: string,
): Promise<string | null> {
  try {
    assertSafeBasename(themeId, "theme id");
  } catch {
    return null;
  }
  const root = rootOverride || storeRootForHost(host);
  const dir = path.join(root, "saved", themeId);
  const manifestPath = path.join(dir, "background.json");
  let manifestRaw: Record<string, unknown> | null = null;
  try {
    const raw = await fsp.readFile(manifestPath, "utf8");
    if (raw.length > 0 && raw.length <= 262_144) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        manifestRaw = parsed as Record<string, unknown>;
      }
    }
  } catch {
    manifestRaw = null;
  }
  if (manifestRaw && isManifest(manifestRaw) && manifestRaw.background) {
    const bg = manifestRaw.background;
    return resolveBackgroundImagePath(dir, bg);
  }
  if (Array.isArray(liveThemes)) {
    const live = liveThemes.find((item) => item.id === themeId);
    if (live && live.type === "image" && typeof live.path === "string") {
      return live.path;
    }
  }
  return null;
}

export async function resolveControlCenterPreviewFile(
  host: ControlCenterHostId,
  themeId: string,
  liveThemes?: ControlCenterLiveTheme[] | null,
  options: { root?: string } = {},
): Promise<{ filePath: string; mime: string; size: number } | null> {
  if (!isHostId(host) || typeof themeId !== "string" || !themeId.trim()) return null;
  const previewPath = host === "codex" || host === "dsh"
    ? await lookupBackgroundStorePreviewPath(host, themeId, liveThemes, options.root)
    : await lookupStateHostPreviewPath(host, themeId, liveThemes);
  if (!previewPath || !path.isAbsolute(previewPath) || /^[\\/]{2}/.test(previewPath)) {
    return null;
  }
  const validated = await validateImageFile(previewPath, { mode: "fast" }).catch(() => null);
  if (!validated || (host === "codex" || host === "dsh") && validated.size <= 128) return null;
  return {
    filePath: validated.filePath,
    mime: validated.mime || "image/png",
    size: validated.size,
  };
}

function runDoctorCliAsync(cliPath: string, timeoutMs = 45_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "doctor", "--json"], {
      cwd: path.dirname(cliPath),
      env: { ...process.env, BEAUTICODE_PACKAGED_RUNTIME: "1" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (ok: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(value as Record<string, unknown>);
      else reject(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      done(false, new Error("诊断子进程执行超时，请点击「重新体检」重试。"));
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 32 * 1024) stderr += chunk;
    });
    child.once("error", () => done(false, new Error("无法启动诊断进程，请检查本机 Node 环境。")));
    child.once("close", () => {
      // doctor exits with code 1 when any host is NOT_RUNNING / UNVERIFIED; JSON stdout is still authoritative.
      const trimmed = stdout.trim();
      if (!trimmed) {
        done(false, new Error("诊断进程未返回有效报告。"));
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.hosts)) {
          done(false, new Error("诊断报告格式异常。"));
          return;
        }
        done(true, parsed);
      } catch {
        done(false, new Error("诊断报告解析失败。"));
      }
    });
  });
}

function formatDoctorMarkdownFallback(report: Record<string, unknown>): string {
  const hosts = Array.isArray(report.hosts) ? (report.hosts as Array<Record<string, unknown>>) : [];
  const lines = [
    `# beautiCode Doctor ${String(report.version || "")} · ${String(report.platform || "")} · Node ${String(report.node || "")}`,
  ];
  for (const row of hosts) {
    const ev = row.evidence && typeof row.evidence === "object"
      ? Object.entries(row.evidence as Record<string, unknown>)
          .filter(([, v]) => v !== null && v !== "unknown")
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(" ")
      : "";
    lines.push(
      "",
      `## ${String(row.host || "")} [${String(row.code || "")}]`,
      String(row.reason || ""),
      `建议 ${String(row.advice || "")}`,
      `证据 ${ev}`,
    );
  }
  return lines.join("  \n");
}

function awaitDetachedChildSpawn(
  child: { pid?: number | undefined; once?: (event: string, listener: (...args: unknown[]) => void) => unknown; on?: (event: string, listener: (...args: unknown[]) => void) => unknown; unref?: () => void },
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) child.unref?.();
      resolve(ok);
    };
    const bindOnce = typeof child.once === "function" ? child.once.bind(child) : child.on?.bind(child);
    if (!bindOnce) {
      finish(Number.isInteger(child.pid) && (child.pid ?? 0) > 0);
      return;
    }
    bindOnce("error", () => finish(false));
    bindOnce("spawn", () => finish(true));
    // Fallback for real/mock children that already assigned a pid without emitting spawn immediately.
    timer = setTimeout(() => {
      finish(Number.isInteger(child.pid) && (child.pid ?? 0) > 0);
    }, 300);
  });
}

export function createControlCenterBackend(adapter: ControlCenterHostAdapter) {
  const repairFile = path.join(adapter.dataRoot ?? path.dirname(stateFileForHost(adapter.host)),
    ".control-repair-" + adapter.host + ".jsonl");

  async function readRepairReceipt() {
    const stat = await fsp.lstat(repairFile).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    const [start, final] = (await fsp.readFile(repairFile, "utf8")).split("\n");
    const { at, target } = JSON.parse(start || "{}");
    if (!Number.isSafeInteger(at) || (target !== "all" && target !== adapter.host)) return null;
    const result = JSON.parse(final || "{}");
    const state = ["ready", "partial-failed", "failed", "installed-pending-verify", "guardian-not-ready",
      "client-blocked", "all-skipped"].includes(result.state) ? result.state
      : Date.now() - at > 600_000 ? "unverified" : "pending";
    const hosts = [];
    if (Array.isArray(result.hosts)) {
      for (const row of result.hosts.slice(0, ALL_HOSTS.length)) {
        if (isHostId(row?.host) && typeof row.code === "string" && /^[A-Z_]{1,48}$/.test(row.code)) {
          hosts.push({ host: row.host, code: row.code });
        }
      }
    }
    return { at, target, state, hosts };
  }

  const selections = new Map<
    string,
    { kind: "image" | "video"; path: string; name: string; expiresAt: number }
  >();
  let desktopModulesPromise: Promise<DesktopModules | null> | null = null;
  let doctorEpoch = 0;
  let inFlightDoctor: { epoch: number; promise: Promise<{ report: Record<string, unknown>; text: string }> } | null = null;
  let cachedDoctor: { epoch: number; at: number; data: { report: Record<string, unknown>; text: string } } | null = null;
  let previewPathIndex = new Map<string, string | null>();
  let previewIndexAt = 0;
  const PREVIEW_INDEX_TTL_MS = 10_000;

  function invalidatePreviewIndex() {
    previewPathIndex.clear();
    previewIndexAt = 0;
  }

  function currentHostRootOverride(): string | undefined {
    return adapter.store?.paths?.root || adapter.dataRoot || undefined;
  }

  function profileDependencies(desktop: DesktopModules, targetHost?: ControlCenterHostId) {
    if (targetHost !== adapter.host || (!adapter.store && !adapter.dataRoot)) return {};
    return {
      openStore: (h: string) => h === adapter.host && adapter.store
        ? adapter.store
        : desktop.openLibrary(h, h === adapter.host ? adapter.dataRoot : undefined),
    };
  }

  function getDesktopModules() {
    if (!desktopModulesPromise) {
      const loader = typeof adapter.loadDesktopModules === "function"
        ? adapter.loadDesktopModules
        : () => loadDesktopModules(adapter.desktopSrcDir);
      desktopModulesPromise = loader()
        .then((mod) => {
          if (!mod) desktopModulesPromise = null;
          return mod;
        })
        .catch(() => {
          desktopModulesPromise = null;
          return null;
        });
    }
    return desktopModulesPromise;
  }

  function pruneSelections() {
    const now = Date.now();
    for (const [key, item] of selections) {
      if (item.expiresAt <= now) selections.delete(key);
    }
    while (selections.size > 16) {
      const oldest = selections.keys().next().value;
      if (oldest) selections.delete(oldest);
      else break;
    }
  }

  async function listRows(scope: "current" | "all"): Promise<InternalThemeRow[]> {
    const live = adapter.listCurrentHostThemes
      ? await adapter.listCurrentHostThemes().catch(() => null)
      : null;
    const currentRoot = currentHostRootOverride();
    if (scope === "current") {
      return readHostRows(adapter.host, live, currentRoot);
    }
    const all: InternalThemeRow[] = [];
    for (const host of ALL_HOSTS) {
      const rows = await readHostRows(
        host,
        host === adapter.host ? live : null,
        host === adapter.host ? currentRoot : undefined,
      ).catch(() => []);
      all.push(...rows);
    }
    return all;
  }

  async function handle(
    rawRequest: Record<string, unknown>,
    callCtx?: { pickMedia?: ControlCenterHostAdapter["pickMedia"]; attachPreviewFile?: (filePath: string, inputId: string) => Promise<boolean> },
  ): Promise<Record<string, unknown>> {
    const pickMedia = callCtx?.pickMedia ?? adapter.pickMedia;
    const action = String(rawRequest.action || "");
    const payload =
      rawRequest.payload && typeof rawRequest.payload === "object" && !Array.isArray(rawRequest.payload)
        ? (rawRequest.payload as Record<string, unknown>)
        : {};

    try {
      // Omission means this host. A stale/invalid explicit target must never mutate it.
      if (["apply", "edit", "delete", "relink", "snapshots", "recover", "repair"].includes(action)
          && Object.hasOwn(payload, "host") && !isHostId(payload.host)) {
        return { ok: false, error: "未知宿主，未执行操作。" };
      }
      // The DSH HTTP bridge can display other hosts, but cannot administer them.
      if (adapter.host === "dsh" && (
        (action === "repair" && (payload.host !== "dsh" || String(payload.action) === "install-all")) ||
        (["edit", "relink", "recover"].includes(action) && payload.host && payload.host !== "dsh")
      )) return { ok: false, error: "请在目标宿主内执行此操作。" };
      if (action === "library") {
        const scope = payload.scope === "all" ? "all" : "current";
        const rows = await listRows(scope);
        previewPathIndex = new Map(rows.map((row) => [`${row.item.host}:${row.item.id}`, row.previewPath]));
        previewIndexAt = Date.now();
        const themes = rows.map((row) => row.item).sort((a, b) => {
          if (a.host === adapter.host && b.host !== adapter.host) return -1;
          if (b.host === adapter.host && a.host !== adapter.host) return 1;
          if (a.current !== b.current) return a.current ? -1 : 1;
          if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
          if (a.builtin !== b.builtin) return a.builtin ? 1 : -1;
          return (b.lastUsedAt || b.savedAt).localeCompare(a.lastUsedAt || a.savedAt);
        });
        const current = themes.find((t) => t.host === adapter.host && t.current);
        return {
          ok: true,
          currentHost: adapter.host,
          scope,
          themes,
          activeThemeId: current?.id ?? null,
          supportsSnapshots: adapter.host === "codex" || adapter.host === "dsh",
        };
      }

      if (action === "preview") {
        const host = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: true, mode: "unavailable" };
        let preview: { filePath: string; mime: string; size: number } | null = null;
        const indexKey = `${host}:${themeId}`;
        if (previewIndexAt > 0 && Date.now() - previewIndexAt < PREVIEW_INDEX_TTL_MS && previewPathIndex.has(indexKey)) {
          const indexedPath = previewPathIndex.get(indexKey);
          if (indexedPath && path.isAbsolute(indexedPath) && !/^[\\/]{2}/.test(indexedPath)) {
            const validated = await validateImageFile(indexedPath, { mode: "fast" }).catch(() => null);
            if (validated && (!(host === "codex" || host === "dsh") || validated.size > 128)) {
              preview = {
                filePath: validated.filePath,
                mime: validated.mime || "image/png",
                size: validated.size,
              };
            }
          }
        } else {
          const live = host === adapter.host && adapter.listCurrentHostThemes
            ? await adapter.listCurrentHostThemes().catch(() => null)
            : null;
          const previewRoot = host === adapter.host ? currentHostRootOverride() : undefined;
          preview = await resolveControlCenterPreviewFile(host, themeId, live, {
            ...(previewRoot ? { root: previewRoot } : {}),
          });
        }
        if (!preview) return { ok: true, mode: "unavailable" };
        if (preview.size <= MAX_INLINE_PREVIEW_BYTES) {
          const buf = await fsp.readFile(preview.filePath);
          return {
            ok: true,
            mode: "data-url",
            dataUrl: `data:${preview.mime};base64,${buf.toString("base64")}`,
          };
        }
        const attachPreview = callCtx?.attachPreviewFile ?? adapter.attachPreviewFile;
        const token = payload.deliveryId;
        if (attachPreview && typeof token === "string" && /^[0-9a-f]{32}$/.test(token)) {
          const attached = await attachPreview(preview.filePath, "beauticode-cc-preview-" + token).catch(() => false);
          if (attached) return { ok: true, mode: "file-input" };
        }
        return { ok: true, mode: "unavailable" };
      }

      if (action === "apply") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        if (targetHost === adapter.host) {
          return await adapter.applyCurrentHostTheme({ themeId });
        }
        const rows = await readHostRows(targetHost);
        const found = rows.find((row) => row.item.id === themeId);
        if (!found || !found.mediaPath || found.item.type === "scene") {
          return { ok: false, error: "该跨宿主主题缺少可用的本地媒体文件。" };
        }
        return await adapter.applyCurrentHostTheme({
          sourceHost: targetHost,
          filePath: found.mediaPath,
          mediaType: found.item.type,
          name: found.item.name,
        });
      }

      if (action === "pick") {
        const kind = payload.kind === "video" ? "video" : "image";
        if (!pickMedia) {
          return { ok: false, error: "当前宿主暂未启用内置文件选择器。" };
        }
        const picked = await pickMedia(kind);
        if (picked.cancelled) return { ok: true, cancelled: true };
        pruneSelections();
        const selectionId = crypto.randomUUID();
        const fileName = picked.name || path.basename(picked.path);
        const suggestedName = path.parse(fileName).name.slice(0, 80) || "新主题";
        selections.set(selectionId, {
          kind,
          path: picked.path,
          name: fileName,
          expiresAt: Date.now() + SELECTION_TTL_MS,
        });
        return { ok: true, selectionId, fileName, suggestedName };
      }

      if (action === "import-selected") {
        invalidatePreviewIndex();
        pruneSelections();
        const selectionId = typeof payload.selectionId === "string" ? payload.selectionId.trim() : "";
        const themeName = typeof payload.themeName === "string" ? payload.themeName.trim() : "";
        const selected = selections.get(selectionId);
        selections.delete(selectionId);
        if (!selected) return { ok: false, error: "文件选择令牌已过期，请重新选择。" };
        if (!themeName || themeName.length > 80 || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(themeName)) {
          return { ok: false, error: "主题名称无效。" };
        }
        if (adapter.importLocalMedia) {
          return await adapter.importLocalMedia({
            kind: selected.kind,
            filePath: selected.path,
            themeName,
          });
        }
        return await adapter.applyCurrentHostTheme({
          filePath: selected.path,
          mediaType: selected.kind,
          name: themeName,
        });
      }

      if (action === "clear") {
        invalidatePreviewIndex();
        return await adapter.clearBackground();
      }

      if (action === "edit") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        const patch = validatePatch({
          ...(payload.name !== undefined ? { name: String(payload.name) } : {}),
          ...(payload.favorite !== undefined ? { favorite: Boolean(payload.favorite) } : {}),
          ...(Array.isArray(payload.tags) ? { tags: payload.tags.map(String) } : {}),
        });
        if (targetHost === adapter.host && adapter.editCurrentHostTheme) {
          return await adapter.editCurrentHostTheme(themeId, patch);
        }
        if (targetHost === "codex" || targetHost === "dsh") {
          const hostStore = targetHost === adapter.host ? adapter.store : undefined;
          const hostRoot = targetHost === adapter.host ? adapter.dataRoot : undefined;
          await editBackgroundStoreThemeMeta(targetHost, themeId, patch, {
            ...(hostStore ? { store: hostStore } : {}),
            ...(hostRoot ? { root: hostRoot } : {}),
          });
          return { ok: true, message: "已更新主题信息。" };
        }
        return { ok: false, error: `请在 ${HOST_LABELS[targetHost]} 客户端内编辑该宿主主题。` };
      }

      if (action === "delete") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        if (targetHost === adapter.host && adapter.deleteCurrentHostTheme) {
          return await adapter.deleteCurrentHostTheme(themeId);
        }
        return { ok: false, error: `请切换到 ${HOST_LABELS[targetHost]} 客户端内删除该宿主主题。` };
      }

      if (action === "relink") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        const kind = payload.kind === "video" ? "video" : "image";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        if (targetHost === adapter.host && pickMedia && adapter.relinkCurrentHostTheme) {
          const picked = await pickMedia(kind);
          if (picked.cancelled) return { ok: true, cancelled: true, message: "已取消重新关联。" };
          return await adapter.relinkCurrentHostTheme(themeId, picked.path);
        }
        const desktop = await getDesktopModules();
        if (!desktop) return { ok: false, error: "未检测到 beauticode-desktop 模块，暂无法重新关联。" };
        return await desktop.executeRepairAction({
          action: "pick-relink",
          host: targetHost,
          id: themeId,
          kind,
        }, {
          ...profileDependencies(desktop, targetHost),
          ...(targetHost === adapter.host && pickMedia ? { pickMedia } : {}),
        });
      }

      if (action === "snapshots") {
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        if (targetHost !== "codex" && targetHost !== "dsh") {
          return { ok: true, supported: false, snapshots: [] };
        }
        const desktop = await getDesktopModules();
        if (!desktop) return { ok: true, supported: false, snapshots: [] };
        const hostStore = targetHost === adapter.host && adapter.store
          ? adapter.store
          : desktop.openLibrary(
              targetHost,
              targetHost === adapter.host && adapter.dataRoot ? adapter.dataRoot : undefined,
            );
        const raw = typeof desktop.listRecoverySnapshots === "function"
          ? await desktop.listRecoverySnapshots(hostStore)
          : await desktop.recoverDeleted(hostStore, {}).catch(() => []);
        const snapshots = Array.isArray(raw)
          ? raw
          : (raw && typeof raw === "object" && Array.isArray((raw as { snapshots?: unknown }).snapshots))
            ? (raw as { snapshots: unknown[] }).snapshots
            : [];
        return { ok: true, supported: true, snapshots };
      }

      if (action === "recover") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const snapshot = typeof payload.snapshot === "string" ? payload.snapshot.trim() : "";
        if (!snapshot) return { ok: false, error: "缺少恢复快照名称。" };
        const desktop = await getDesktopModules();
        if (!desktop) return { ok: false, error: "未检测到 beauticode-desktop 恢复模块。" };
        return await desktop.executeRepairAction(
          {
            action: "recover",
            host: targetHost,
            snapshot,
          },
          profileDependencies(desktop, targetHost),
        );
      }

      if (action === "doctor") {
        const force = payload.force === true;
        if (!force && cachedDoctor && Date.now() - cachedDoctor.at < 15_000) {
          return { ok: true, ...cachedDoctor.data };
        }
        let executeDoctor: () => Promise<Record<string, unknown>>;
        if (typeof adapter.runDoctorCli === "function") {
          executeDoctor = adapter.runDoctorCli;
        } else {
          const srcDir = resolveDesktopPackageSrcDir(adapter.desktopSrcDir);
          const cliPath = resolveDesktopCliBin(srcDir);
          if (!cliPath) {
            const pkgName = process.platform === "linux" ? "beauticode-linux" : "beauticode-desktop";
            return {
              ok: false,
              error: `未检测到 ${pkgName} 诊断组件，请通过 ${pkgName} all install 安装完整包。`,
            };
          }
          executeDoctor = () => runDoctorCliAsync(cliPath);
        }
        // Always run doctor asynchronously in a child process so host guardian
        // event loops never freeze on synchronous health probes.
        // On force=true (e.g. post-repair refresh), never reuse a pre-existing
        // in-flight probe started before the mutation; guard cache writes by epoch
        // so an older slower probe can never overwrite a newer report.
        if (!force && inFlightDoctor) {
          const data = await inFlightDoctor.promise;
          return { ok: true, ...data };
        }
        const epoch = ++doctorEpoch;
        const run = executeDoctor()
          .then((report) => {
            const data = { report, text: formatDoctorMarkdownFallback(report) };
            if (!cachedDoctor || epoch >= cachedDoctor.epoch) {
              cachedDoctor = { epoch, at: Date.now(), data };
            }
            return data;
          })
          .finally(() => {
            if (inFlightDoctor?.epoch === epoch) {
              inFlightDoctor = null;
            }
          });
        inFlightDoctor = { epoch, promise: run };
        const data = await run;
        return { ok: true, ...data };
      }

      if (action === "repair-status") {
        return { ok: true, receipt: adapter.host === "dsh" ? null : await readRepairReceipt() };
      }
      if (action === "repair") {
        const repairAct = String(payload.action || "");
        if (!["install-all", "install-host", "quick-launch", "backup", "backup-config"].includes(repairAct)) {
          return { ok: false, error: "不支持的修复动作。" };
        }
        const normalizedAct = repairAct === "backup" ? "backup-config" : repairAct;
        const targetHost = isHostId(payload.host) ? payload.host : undefined;
        // Repairing the currently running host (or install-all) restarts our own guardian process.
        // Spawn the CLI detached so the install finishes cleanly without hanging this RPC.
        const restartsSelf =
          normalizedAct === "install-all" ||
          (normalizedAct === "install-host" && targetHost === adapter.host && adapter.host !== "dsh");
        if (restartsSelf) {
          const srcDir = resolveDesktopPackageSrcDir(adapter.desktopSrcDir);
          const cliPath = resolveDesktopCliBin(srcDir);
          if (!cliPath) {
            const pkgName = process.platform === "linux" ? "beauticode-linux" : "beauticode-desktop";
            return { ok: false, error: `未检测到 ${pkgName} 命令行入口。` };
          }
          if ((await readRepairReceipt())?.state === "pending") {
            return { ok: false, reconnecting: true, error: "后台修复仍在执行，请先等待体检结果。" };
          }
          const target = normalizedAct === "install-all" ? "all" : adapter.host;
          const worker = fileURLToPath(new URL("./control-repair-worker.js", import.meta.url));
          const actions = pathToFileURL(path.join(srcDir!, "control-actions.mjs")).href;
          const spawnFn = adapter.spawnDetached ?? spawn;
          const temp = repairFile + "." + crypto.randomUUID();
          let receipt;
          let published = false;
          try {
            await fsp.mkdir(path.dirname(repairFile), { recursive: true });
            receipt = await fsp.open(temp, "ax", 0o600);
            await receipt.writeFile(JSON.stringify({ at: Date.now(), target }) + "\n");
            await receipt.sync();
            // Windows can briefly deny replacement while a just-finished child
            // releases its inherited handle. Never delete the previous receipt.
            for (let attempt = 0; ; attempt++) {
              try {
                await fsp.rename(temp, repairFile);
                break;
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY")) throw error;
                await new Promise(resolve => setTimeout(resolve, 40));
              }
            }
            published = true;
            const child = spawnFn(process.execPath, [worker, actions, target], {
              cwd: path.dirname(cliPath),
              env: { ...process.env, BEAUTICODE_PACKAGED_RUNTIME: "1" },
              detached: true,
              stdio: ["ignore", "ignore", "ignore", receipt.fd],
              windowsHide: true,
            });
            if (!await awaitDetachedChildSpawn(child)) throw new Error();
            return {
              ok: true, reconnecting: true,
              message: "已启动后台修复，重连后可在体检页查看执行结果。",
            };
          } catch {
            if (published) await receipt?.writeFile('{"state":"failed"}\n').catch(() => {});
            return { ok: false, error: "无法启动后台修复进程，请检查本机环境与权限后重试。" };
          } finally {
            await receipt?.close().catch(() => {});
            if (receipt && !published) await fsp.unlink(temp).catch(() => {});
          }
        }
        const desktop = await getDesktopModules();
        if (!desktop) {
          return { ok: false, error: "未检测到 beauticode-desktop 修复组件。" };
        }
        return await desktop.executeRepairAction({
          action: normalizedAct,
          ...(targetHost ? { host: targetHost } : {}),
        }, profileDependencies(desktop, targetHost));
      }

      if (action === "online-catalog") {
        if (!adapter.onlineCatalog) {
          return { ok: false, error: "外部皮肤站当前未启用，不影响本地「我的主题库」使用。" };
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ONLINE_TIMEOUT_MS);
        try {
          const query: { q?: string; type?: string } = {};
          if (typeof payload.q === "string" && payload.q.trim()) query.q = payload.q.trim();
          if (payload.type === "image" || payload.type === "video") query.type = payload.type;
          const res = await adapter.onlineCatalog(query, controller.signal);
          if (res.ok === false) {
            return {
              ok: false,
              error: res.error || "外部皮肤站（hnnulwh.cn）暂不可达，不影响本地主题库使用。",
            };
          }
          return {
            ok: true,
            skins: Array.isArray(res.skins) ? res.skins : [],
            url: res.url || "",
            canInstall: Boolean(adapter.onlineInstall),
          };
        } catch {
          return {
            ok: false,
            error: "外部皮肤站（hnnulwh.cn）连接超时或服务器暂不可达，不影响本地「我的主题库」使用。",
          };
        } finally {
          clearTimeout(timer);
        }
      }

      if (action === "online-install") {
        invalidatePreviewIndex();
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id || !isSafeSkinId(id)) return { ok: false, error: "皮肤 ID 无效。" };
        if (!adapter.onlineInstall) return { ok: false, error: "外部皮肤安装暂不可用。" };
        const timeoutMs = Number.isFinite(adapter.onlineInstallTimeoutMs) && (adapter.onlineInstallTimeoutMs ?? 0) > 0
          ? Number(adapter.onlineInstallTimeoutMs)
          : ONLINE_INSTALL_TIMEOUT_MS;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("操作超时。")), timeoutMs);
        try {
          return await adapter.onlineInstall(id, controller.signal);
        } catch (error) {
          const structured = error && typeof error === "object"
            ? (error as {
                applied?: unknown;
                rolledBack?: unknown;
                pendingVerify?: unknown;
                recoveryPending?: unknown;
                commitState?: unknown;
                phase?: unknown;
              })
            : null;
          if (structured?.applied === true) {
            return {
              ok: false,
              status: "applied-unconfirmed",
              applied: true,
              rolledBack: false,
              pendingVerify: false,
              ...(structured.recoveryPending === true ? { recoveryPending: true } : {}),
              error: sanitizeControlCenterError(
                error,
                "新皮肤已应用到宿主，但后续确认或连接中断；已保留新文件，请刷新确认当前背景。",
              ),
            };
          }
          if (
            structured?.phase === "apply-unknown" ||
            structured?.commitState === "unknown-pending" ||
            structured?.pendingVerify === true
          ) {
            return {
              ok: false,
              status: structured?.phase === "cleanup-failed"
                ? "cleanup-failed"
                : structured?.phase === "restore-failed"
                  ? "restore-failed"
                  : "unknown-pending",
              applied: false,
              rolledBack: false,
              pendingVerify: true,
              recoveryPending: structured?.recoveryPending !== false,
              error: sanitizeControlCenterError(
                error,
                "皮肤应用状态未确认，已保留文件以避免背景失效，请刷新或重连后核实当前背景。",
              ),
            };
          }
          if (
            structured?.phase === "restore-failed" ||
            structured?.phase === "cleanup-failed" ||
            structured?.recoveryPending === true
          ) {
            return {
              ok: false,
              status: String(structured.phase || "recovery-pending"),
              applied: false,
              rolledBack: false,
              pendingVerify: true,
              recoveryPending: true,
              error: sanitizeControlCenterError(
                error,
                "外部皮肤安装未完成且自动恢复受阻，已保留备份与恢复记录，请稍后核实。",
              ),
            };
          }
          if (controller.signal.aborted) {
            // Only report rollback/unchanged when download phase aborted before touching target
            // or rollback was explicitly confirmed; never claim unchanged for unknown apply state!
            const confirmedRollback =
              structured?.rolledBack === true || structured?.phase === "download";
            if (confirmedRollback) {
              return {
                ok: false,
                status: "rolled-back",
                applied: false,
                rolledBack: true,
                pendingVerify: false,
                error: "下载外部皮肤超时，原背景保持不变，请稍后重试。",
              };
            }
            return {
              ok: false,
              status: "unknown-pending",
              applied: false,
              rolledBack: false,
              pendingVerify: true,
              recoveryPending: true,
              error: "皮肤安装等待超时且状态未确认，已保留文件以避免背景失效，请刷新后核实当前背景。",
            };
          }
          const confirmedRollback = structured?.rolledBack === true;
          return {
            ok: false,
            status: confirmedRollback ? "rolled-back" : "unknown-pending",
            applied: false,
            rolledBack: confirmedRollback,
            pendingVerify: !confirmedRollback,
            ...(confirmedRollback ? {} : { recoveryPending: true }),
            error: sanitizeControlCenterError(
              error,
              confirmedRollback
                ? "外部皮肤安装失败，原背景保持不变。"
                : "外部皮肤安装中断且结果待核实，已保守保留相关文件，请刷新后确认当前背景。",
            ),
          };
        } finally {
          clearTimeout(timer);
        }
      }

      return { ok: false, error: "未知的控制中心操作。" };
    } catch (error) {
      return {
        ok: false,
        error: sanitizeControlCenterError(error),
      };
    }
  }

  return { handle };
}
