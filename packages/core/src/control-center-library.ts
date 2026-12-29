import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BackgroundStore, isManifest } from "./background-store.js";
import { SAVED_META_NAME } from "./constants.js";
import { resolveBackgroundImagePath, resolveBackgroundVideoPath } from "./media-source.js";
import { assertSafeBasename, validateImageFile, validateVideoFile } from "./media-validation.js";
import type { ControlCenterHostId } from "./control-center-modal.js";
import { HOST_LABELS, type ControlCenterLiveTheme, type InternalThemeRow, isHostId, stateFileForHost, storeRootForHost } from "./control-center-contract.js";

export async function safeLstat(file: string): Promise<fs.Stats | null> {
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
    let mediaPath: string | null, posterPath: string | null;
    try {
      posterPath = resolveBackgroundImagePath(dir, bg);
      mediaPath = bg.type === "video" ? resolveBackgroundVideoPath(dir, bg) : posterPath;
    } catch {
      // One malformed managed basename must not hide the other saved themes.
      continue;
    }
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

export async function readHostRows(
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
