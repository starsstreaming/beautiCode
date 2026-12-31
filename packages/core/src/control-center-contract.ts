import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { BackgroundStore } from "./background-store.js";
import { toChineseErrorMessage } from "./error-message.js";
import { hostDataRoot } from "./paths.js";
import type { ControlCenterHostId } from "./control-center-modal.js";
import type { SkinCatalogQuery } from "./skin-source.js";

export const ALL_HOSTS: readonly ControlCenterHostId[] = [
  "codex",
  "workbuddy",
  "cursor",
  "doubao",
  "doubaowork",
  "dsh",
];

export const HOST_LABELS: Record<ControlCenterHostId, string> = {
  codex: "Codex",
  dsh: "DSH",
  workbuddy: "WorkBuddy",
  cursor: "Cursor",
  doubao: "豆包",
  doubaowork: "DoubaoWork",
};

export const MAX_INLINE_PREVIEW_BYTES = 120 * 1024;
export const SELECTION_TTL_MS = 5 * 60 * 1000;
export const ONLINE_TIMEOUT_MS = 30_000;
export const ONLINE_INSTALL_TIMEOUT_MS = 180_000;
export const CONTROL_CENTER_MAX_PAYLOAD_BYTES = 65_536;

export function sanitizeControlCenterError(raw: unknown, fallback = "控制中心操作失败。"): string {
  const translated = toChineseErrorMessage(raw instanceof Error ? raw.message : String(raw ?? "")).trim();
  if (!translated) return fallback;
  const firstLine = translated.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() || "";
  if (!firstLine) return fallback;
  // A path or quoted credential can contain spaces. Keep the diagnostic
  // prefix without guessing which part of the suffix is safe to display.
  const scrubbed = firstLine
    .replace(/(?:file:\/\/|\b[a-z]:[\\/]|\\\\|\/(?:Users|home|var|tmp|etc|opt|Applications|private|Volumes)\/).*$/i, "[已隐藏路径]")
    .replace(/\b(?:Bearer\s+|(?:Bearer|token|secret|api[-_]?key|password)\s*[=:]).*$/i, "[已脱敏]")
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
  /** Shared across all hosts in one installation. Override only for isolated tests. */
  repairRoot?: string;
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
    query: SkinCatalogQuery,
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

export interface InternalThemeRow {
  item: ControlCenterThemeItem;
  mediaPath: string | null;
  previewPath: string | null;
  savedDir?: string;
}

export function isHostId(value: unknown): value is ControlCenterHostId {
  return typeof value === "string" && (ALL_HOSTS as readonly string[]).includes(value);
}

export function localBeautiCodeRoot(): string {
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

export function stateFileForHost(host: ControlCenterHostId): string {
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

export function storeRootForHost(host: "codex" | "dsh"): string {
  if (host === "dsh") {
    const dshEnv = process.env.BEAUTICODE_DATA_ROOT ||
      (!process.env.LOCALAPPDATA ? path.join(os.homedir(), ".beauticode") : undefined);
    return hostDataRoot("dsh", dshEnv);
  }
  return hostDataRoot("codex");
}

export interface DesktopModules {
  runDoctor: (host?: string) => Promise<Record<string, unknown>>;
  formatDoctor: (report: Record<string, unknown>, format?: string) => string;
  executeRepairAction: (request: Record<string, unknown>, deps?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openLibrary: (host: string, root?: string) => unknown;
  relink: (store: unknown, host: string, opts: Record<string, unknown>) => Promise<unknown>;
  recoverDeleted: (store: unknown, opts: Record<string, unknown>) => Promise<unknown>;
  listRecoverySnapshots?: (store: unknown) => Promise<unknown[]>;
}
