import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
} from "./constants.js";
import {
  validateImageFile,
  validateVideoFile,
} from "./media-validation.js";
import { normalizeBackgroundEffects } from "./types.js";
import { createSerialTaskQueue } from "./serial-task.js";
import { acquireFileLock } from "./file-lock.js";
import type { BackgroundEffects } from "./types.js";

/** The production skin center is intentionally not configurable at runtime. */
export const SKIN_CENTER_ORIGIN = "https://hnnulwh.cn" as const;
export const SKIN_ID_PATTERN = /^skin-[a-z0-9]{8,40}$/;

const CATALOG_MAX_BYTES = 512 * 1024;
const METADATA_MAX_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_APPLY_TIMEOUT_MS = 30_000;

export type SkinAssetPart = "image" | "video";

export interface ApprovedSkin {
  source: "hnnulwh";
  sourceSkinId: string;
  /** Explicit version or normalized publication revision; not necessarily semver. */
  sourceVersion: string;
  id: string;
  name: string;
  type: "image" | "video";
  status: "approved";
  assetUrl: string;
  effects?: BackgroundEffects;
}

export interface SkinCatalogDownload {
  filePath: string;
  tempDir: string;
  bytes: number;
  contentType: string | null;
  skin: ApprovedSkin;
  part: SkinAssetPart;
}

export class SkinCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkinCatalogError";
  }
}

export type OnlineSkinInstallPhase =
  | "download"
  | "backup"
  | "replace"
  | "apply"
  | "apply-unknown"
  | "post-apply"
  | "cleanup-failed"
  | "restore-failed";

export type OnlineSkinCommitState =
  | "not-dispatched"
  | "confirmed-not-committed"
  | "committed"
  | "unknown-pending"
  | "confirmed-rolled-back";

export function markNotCommittedError(error: unknown): Error {
  const err = error instanceof Error ? error : new Error(String(error ?? "外部皮肤应用未提交。"));
  Object.defineProperty(err, "notCommitted", {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return err;
}

function isExplicitNotCommittedError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { notCommitted?: unknown }).notCommitted === true,
  );
}

export class OnlineSkinInstallError extends SkinCatalogError {
  readonly phase: OnlineSkinInstallPhase;
  readonly commitState: OnlineSkinCommitState;
  readonly applied: boolean;
  readonly rolledBack: boolean;
  readonly pendingVerify: boolean;
  readonly recoveryPending: boolean;
  readonly requestId?: string;
  readonly file?: string;
  readonly backupPath?: string;

  constructor(
    message: string,
    details: {
      phase: OnlineSkinInstallPhase;
      commitState?: OnlineSkinCommitState;
      applied: boolean;
      rolledBack: boolean;
      pendingVerify?: boolean;
      recoveryPending?: boolean;
      requestId?: string;
      file?: string;
      backupPath?: string;
    },
  ) {
    super(message);
    this.name = "OnlineSkinInstallError";
    this.phase = details.phase;
    this.commitState =
      details.commitState ??
      (details.applied
        ? "committed"
        : details.rolledBack
          ? "confirmed-rolled-back"
          : "unknown-pending");
    this.applied = details.applied;
    this.rolledBack = details.rolledBack;
    this.pendingVerify = Boolean(details.pendingVerify);
    this.recoveryPending = Boolean(details.recoveryPending);
    if (details.requestId) this.requestId = details.requestId;
    if (details.file) this.file = details.file;
    if (details.backupPath) this.backupPath = details.backupPath;
  }
}

type FetchImpl = typeof fetch;

function assertObject(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SkinCatalogError(message);
  }
  return value as Record<string, unknown>;
}

export function isSafeSkinId(id: unknown): id is string {
  return typeof id === "string" && SKIN_ID_PATTERN.test(id);
}

function assertSafeSkinId(id: unknown): asserts id is string {
  if (!isSafeSkinId(id)) throw new SkinCatalogError("Skin ID is invalid.");
}

function normalizeSourceVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return null;
  return trimmed;
}

const ISO_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length > 64) return null;
  const match = ISO_TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offset = match[8] ?? "";
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  if (
    month < 1 || month > 12 ||
    day < 1 || day > daysInMonth ||
    hour > 23 || minute > 59 || second > 59 ||
    (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4, 6)) > 59))
  ) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.valueOf())) return null;
  // The normalized UTC value is stable across equivalent offsets and fractions.
  return parsed.toISOString();
}

function sourceRevisionOf(value: Record<string, unknown>): string {
  const version = normalizeSourceVersion(value.version);
  if (version) return `version:${version}`;

  const updatedAt = normalizeTimestamp(value.updatedAt);
  if (updatedAt) return `updatedAt:${updatedAt}`;

  const etag = normalizeSourceVersion(value.etag ?? value.ETag);
  if (etag) return `etag:${etag}`;

  const approvedAt = normalizeTimestamp(value.approvedAt);
  if (approvedAt) return `approved-at:${approvedAt}`;

  throw new SkinCatalogError(
    "Skin metadata has no version, updatedAt, ETag, or valid approvedAt publication revision.",
  );
}

function skinAssetUrl(id: string, part: SkinAssetPart): string {
  assertSafeSkinId(id);
  return `${SKIN_CENTER_ORIGIN}/api/skins/${id}/${part}`;
}

export function parseApprovedSkin(value: unknown): ApprovedSkin {
  const raw = assertObject(value, "Skin metadata is malformed.");
  assertSafeSkinId(raw.id);
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 80) : "";
  if (!name) throw new SkinCatalogError("Skin metadata has no name.");
  if (raw.type !== "image" && raw.type !== "video") {
    throw new SkinCatalogError("Skin metadata has an invalid type.");
  }
  if (raw.status !== "approved") {
    throw new SkinCatalogError("Skin is not approved.");
  }
  const sourceVersion = sourceRevisionOf(raw);
  const effects = normalizeBackgroundEffects(raw.effects);
  return {
    source: "hnnulwh",
    sourceSkinId: raw.id,
    sourceVersion,
    id: raw.id,
    name,
    type: raw.type,
    status: "approved",
    assetUrl: skinAssetUrl(raw.id, raw.type),
    ...(effects ? { effects } : {}),
  };
}

export function parseApprovedSkinCatalog(value: unknown): ApprovedSkin[] {
  const body = assertObject(value, "Skin catalog is malformed.");
  if (body.ok === false) throw new SkinCatalogError("Skin catalog is unavailable.");
  if (!Array.isArray(body.skins)) throw new SkinCatalogError("Skin catalog is malformed.");
  return body.skins.map(parseApprovedSkin);
}

function requestUrl(pathname: string, query?: Record<string, string | undefined>): URL {
  const target = new URL(pathname, `${SKIN_CENTER_ORIGIN}/`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value) target.searchParams.set(key, value);
  }
  return target;
}

function assertResponseOrigin(response: Response, expected: URL): void {
  const finalUrl = response.url || expected.href;
  let final: URL;
  try {
    final = new URL(finalUrl);
  } catch {
    throw new SkinCatalogError("Skin center returned an invalid final URL.");
  }
  if (final.origin !== SKIN_CENTER_ORIGIN) {
    throw new SkinCatalogError("Skin center redirect left the trusted origin.");
  }
}

function responseLength(response: Response): number | null {
  const raw = response.headers.get("content-length");
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SkinCatalogError("Skin center returned an invalid content length.");
  }
  return value;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const length = responseLength(response);
  if (length !== null && length > maxBytes) {
    throw new SkinCatalogError("Skin catalog response exceeds the size limit.");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) {
      throw new SkinCatalogError("Skin catalog response exceeds the size limit.");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      size += chunk.byteLength;
      if (size > maxBytes) throw new SkinCatalogError("Skin catalog response exceeds the size limit.");
      chunks.push(chunk);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

async function fetchJson(
  target: URL,
  maxBytes: number,
  fetchImpl: FetchImpl,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(target, {
      redirect: "error",
      headers: { accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof SkinCatalogError) throw error;
    throw new SkinCatalogError("Unable to connect to the skin center.");
  }
  let text: string;
  try {
    assertResponseOrigin(response, target);
    if (!response.ok) throw new SkinCatalogError("Skin center request failed.");
    text = await readBoundedText(response, maxBytes);
  } catch (error) {
    if (error instanceof SkinCatalogError) throw error;
    throw new SkinCatalogError("Skin center returned an invalid response.");
  } finally { await response.body?.cancel().catch(() => {}); }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SkinCatalogError("Skin center returned invalid JSON.");
  }
}

export async function listApprovedSkins(options: {
  query?: { q?: string; type?: "image" | "video" };
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
} = {}): Promise<ApprovedSkin[]> {
  const target = requestUrl("/api/catalog", options.query);
  const body = await fetchJson(target, CATALOG_MAX_BYTES, options.fetchImpl ?? fetch, options.signal);
  return parseApprovedSkinCatalog(body);
}

export async function getApprovedSkin(
  id: string,
  options: { fetchImpl?: FetchImpl; signal?: AbortSignal } = {},
): Promise<ApprovedSkin> {
  assertSafeSkinId(id);
  const body = await fetchJson(
    requestUrl(`/api/skins/${id}`),
    METADATA_MAX_BYTES,
    options.fetchImpl ?? fetch,
    options.signal,
  );
  const object = assertObject(body, "Skin metadata is malformed.");
  return parseApprovedSkin(object.skin ?? object);
}

function extensionForContentType(contentType: string | null, part: SkinAssetPart): string {
  const mime = (String(contentType ?? "").split(";", 1)[0] ?? "").trim().toLowerCase();
  if (part === "video") return mime === "video/quicktime" ? ".mov" : ".mp4";
  switch (mime) {
    case "image/jpeg": return ".jpg";
    case "image/webp": return ".webp";
    case "image/avif": return ".avif";
    default: return ".png";
  }
}

export async function downloadApprovedAsset(
  skin: ApprovedSkin,
  part: SkinAssetPart,
  options: {
    directory: string;
    fetchImpl?: FetchImpl;
    signal?: AbortSignal;
    stallTimeoutMs?: number;
    onProgress?: (bytes: number, total: number | null) => void;
  },
): Promise<SkinCatalogDownload> {
  if (skin.source !== "hnnulwh" || skin.status !== "approved") {
    throw new SkinCatalogError("Skin metadata is not from the trusted catalog.");
  }
  if (part !== "image" && part !== "video") {
    throw new SkinCatalogError("Skin asset type is invalid.");
  }
  if (part === "video" && skin.type !== "video") {
    throw new SkinCatalogError("Image skins do not have a video asset.");
  }
  const target = new URL(skinAssetUrl(skin.sourceSkinId, part));
  const maxBytes = part === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const stallMs =
    Number.isFinite(options.stallTimeoutMs) && (options.stallTimeoutMs ?? 0) > 0
      ? Number(options.stallTimeoutMs)
      : DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;
  const stallController = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stallController.abort(new SkinCatalogError("Skin asset download stalled."));
    }, stallMs);
  };
  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const signals = [timeoutSignal, stallController.signal];
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  armStallTimer();
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(target, {
      redirect: "error",
      signal,
    });
  } catch (error) {
    clearStallTimer();
    if (stallController.signal.aborted) {
      throw new SkinCatalogError("Skin asset download stalled.");
    }
    if (error instanceof SkinCatalogError) throw error;
    throw new SkinCatalogError("Skin asset download failed.");
  }
  let tempDir: string | undefined;
  try {
    assertResponseOrigin(response, target);
    if (!response.ok || !response.body) throw new SkinCatalogError("Skin asset download failed.");
    const total = responseLength(response);
    if (total !== null && total > maxBytes) throw new SkinCatalogError("Skin asset exceeds the size limit.");

    const downloadRoot = path.resolve(options.directory);
    await fsp.mkdir(downloadRoot, { recursive: true });
    tempDir = await fsp.mkdtemp(path.join(downloadRoot, ".hnnulwh-"));
    const filePath = path.join(tempDir, `asset${extensionForContentType(response.headers.get("content-type"), part)}`);
    let bytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        armStallTimer();
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) {
          callback(new SkinCatalogError("Skin asset exceeds the size limit."));
          return;
        }
        options.onProgress?.(bytes, total);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as never), limiter, fs.createWriteStream(filePath, { flags: "wx" }), { signal });
    clearStallTimer();
    if (part === "image") await validateImageFile(filePath, { maxBytes });
    else await validateVideoFile(filePath, { maxBytes });
    return {
      filePath,
      tempDir,
      bytes,
      contentType: response.headers.get("content-type"),
      skin,
      part,
    };
  } catch (error) {
    clearStallTimer();
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (stallController.signal.aborted) {
      throw new SkinCatalogError("Skin asset download stalled.");
    }
    if (error instanceof SkinCatalogError) throw error;
    throw new SkinCatalogError(error instanceof Error ? error.message : "Skin asset validation failed.");
  } finally {
    clearStallTimer();
    await response.body?.cancel().catch(() => {});
  }
}

export interface InstallApprovedSkinFsOps {
  existsSync?: (targetPath: fs.PathLike) => boolean;
  mkdir?: (targetPath: fs.PathLike, options?: fs.MakeDirectoryOptions) => Promise<string | undefined>;
  rename?: (oldPath: fs.PathLike, newPath: fs.PathLike) => Promise<void>;
  rm?: (targetPath: fs.PathLike, options?: fs.RmOptions) => Promise<void>;
}

export interface InstallApprovedSkinToStateHostOptions {
  /** Keep renderer-owned files separate from the fixed paths used by older guardians. */
  versionedTarget?: boolean;
  skinId: string;
  dataDir: string;
  hostLabel?: string;
  requestId?: string;
  cachedSkin?: ApprovedSkin | null;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  stallTimeoutMs?: number;
  downloadTimeoutMs?: number;
  applyTimeoutMs?: number;
  isCurrent?: () => boolean;
  fsOps?: InstallApprovedSkinFsOps;
  apply: (selection: {
    file: string;
    name: string;
    skin: ApprovedSkin;
    requestId: string;
    signal: AbortSignal;
    provenance: {
      source: ApprovedSkin["source"];
      sourceSkinId: string;
      sourceVersion: string;
    };
  }) => Promise<void>;
  verifyApplied?: (selection: {
    file: string;
    requestId: string;
    skin: ApprovedSkin;
  }) => Promise<"committed" | "not-committed" | "unknown"> | "committed" | "not-committed" | "unknown";
  rollbackApply?: (selection: {
    file: string;
    hadPrevious: boolean;
    skin: ApprovedSkin;
  }) => Promise<void> | void;
  onApplied?: (selection: {
    file: string;
    skin: ApprovedSkin;
  }) => Promise<void> | void;
}

export interface PendingOnlineInstallRecord {
  schema: "beauticode.online-install-journal/v1";
  requestId: string;
  skinId: string;
  file: string;
  fileSha256?: string | undefined;
  fileIdentity?: string | undefined;
  backupPath: string | null;
  createdAt: string;
  state: "unknown-pending" | "committed-backup-preserved" | "cleanup-failed" | "restore-failed";
}

export interface ReconcilePendingOnlineInstallsOptions {
  dataDir: string;
  activeWallpaper?: string | null;
  knownThemePaths?: readonly string[];
  stateReadable?: boolean;
  fsOps?: InstallApprovedSkinFsOps;
}

export interface ReconcilePendingOnlineInstallsResult {
  reconciled: number;
  keptActive: number;
  restored: number;
  removed: number;
  preserved: number;
}

const ONLINE_INSTALL_JOURNAL_FILE = ".online-install-journal.json";
const activeTargetOwners = new Map<string, string>();
// Only guard local journal transactions and ownership changes. Never hold
// the queue across a download, renderer callback, or cancellation.
const withJournal = createSerialTaskQueue();

// Serialize calls in one process, and reject an independently started runner
// before it can move files or overwrite another runner's recovery journal.
const diskQueues = new Map<string, { count: number; run: ReturnType<typeof createSerialTaskQueue> }>();
function withInstallDiskLease<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeOwnershipKey(dataDir);
  const slot = diskQueues.get(key) ?? { count: 0, run: createSerialTaskQueue() };
  diskQueues.set(key, slot);
  slot.count++;
  return slot.run(async () => {
    // Only a complete, recognised record can age out. The core still checks
    // PID liveness and takes its kernel reservation before any stale takeover.
    const file = path.join(dataDir, ".online-install.lock");
    let staleMs = Number.POSITIVE_INFINITY;
    try {
      const owner = JSON.parse(await fsp.readFile(file, "utf8"));
      if (owner?.purpose === "online install" && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
          typeof owner.nonce === "string" && /^[a-f0-9-]{36}$/i.test(owner.nonce) &&
          Number.isFinite(Date.parse(owner.startedAt))) staleMs = 30_000;
    } catch { /* Missing or ambiguous leases get no automatic takeover. */ }
    const lease = await acquireFileLock(file, { purpose: "online install", staleMs });
    try {
      await recoverInterruptedMove(dataDir);
      return await fn();
    }
    finally { await lease.release(); }
  }).finally(() => {
    if (--slot.count === 0) diskQueues.delete(key);
  });
}

function normalizeOwnershipKey(filePath: string): string {
  const resolved = path.resolve(String(filePath || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function journalPathFor(dataDir: string): string {
  return path.join(dataDir, "themes", ONLINE_INSTALL_JOURNAL_FILE);
}

async function sha256FileIfPresent(filePath: string): Promise<string | undefined> {
  try {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

// A retry of the same download can have identical bytes but a new owner.
async function installedFileIdentity(file: string): Promise<string | undefined> {
  try {
    const stat = await fsp.lstat(file, { bigint: true });
    if (stat.isFile()) return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(":");
  } catch {
    // Never use a failed stat to authorize replacing another file.
  }
  return undefined;
}

async function readPendingJournal(dataDir: string): Promise<PendingOnlineInstallRecord[]> {
  try {
    const raw = await fsp.readFile(journalPathFor(dataDir), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) && parsed?.schema !== "beauticode.online-install-journal/v1") {
      throw new Error("unknown journal version");
    }
    const list: unknown[] = Array.isArray(parsed) ? parsed : parsed?.records;
    if (!Array.isArray(list)) throw new Error("unknown journal shape");
    if (!list.every(
      (item: unknown): item is PendingOnlineInstallRecord =>
        Boolean(
          item &&
          typeof item === "object" &&
          (item as PendingOnlineInstallRecord).schema === "beauticode.online-install-journal/v1" &&
          typeof (item as PendingOnlineInstallRecord).requestId === "string" &&
          typeof (item as PendingOnlineInstallRecord).file === "string" &&
          typeof (item as PendingOnlineInstallRecord).skinId === "string" &&
          ["unknown-pending", "committed-backup-preserved", "cleanup-failed", "restore-failed"].includes(
            (item as PendingOnlineInstallRecord).state),
        ),
    )) throw new Error("unknown journal record");
    if (new Set(list.map(item => item.requestId)).size !== list.length) throw new Error("duplicate journal entries");
    return list;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new SkinCatalogError("无法读取在线安装恢复记录；已保留原记录，请先检查或修复。");
  }
}

async function writePendingJournal(
  dataDir: string,
  records: PendingOnlineInstallRecord[],
): Promise<void> {
  const file = journalPathFor(dataDir);
  if (records.length === 0) {
    await fsp.rm(file, { force: true });
    return;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fsp.writeFile(
      tmp,
      JSON.stringify({ schema: "beauticode.online-install-journal/v1", records }, null, 2) + "\n",
      { encoding: "utf8", flag: "wx", flush: true },
    );
    await fsp.rename(tmp, file);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function upsertPendingJournalRecord(
  dataDir: string,
  record: PendingOnlineInstallRecord,
): Promise<void> {
  await withJournal(async () => {
    const existing = await readPendingJournal(dataDir);
    const filtered = existing.filter((item) => item.requestId !== record.requestId);
    filtered.push(record);
    await writePendingJournal(dataDir, filtered);
  }).catch(() => {
    const applied = record.state === "committed-backup-preserved";
    throw new OnlineSkinInstallError("无法保存在线安装恢复记录；请保留现有文件与备份并手动核对，不能保证自动恢复。", {
      phase: applied ? "post-apply" : "apply-unknown",
      commitState: applied ? "committed" : "unknown-pending",
      applied, rolledBack: false, pendingVerify: !applied, recoveryPending: false,
      requestId: record.requestId, file: record.file,
      ...(record.backupPath ? { backupPath: record.backupPath } : {}),
    });
  });
}

function isJournalTarget(themesDir: string, record: PendingOnlineInstallRecord): boolean {
  if (!isSafeSkinId(record.skinId)) return false;
  const ext = path.extname(record.file);
  if (!/^\.(png|jpg|avif|webp|mov|mp4)$/.test(ext)) return false;
  const suffix = path.basename(record.file, ext).slice(record.skinId.length);
  if (suffix && !/^\.install-[a-f0-9]{16}$/.test(suffix)) return false;
  const expected = path.join(themesDir, record.skinId + suffix + ext);
  if (normalizeOwnershipKey(record.file) !== normalizeOwnershipKey(expected)) return false;
  if (record.backupPath === null) return true;
  if (typeof record.backupPath !== "string") return false;
  const backup = normalizeOwnershipKey(record.backupPath);
  const prefix = normalizeOwnershipKey(expected) + ".previous-";
  return backup.startsWith(prefix) && /^\d+-\d+-[a-f0-9]{6}$/.test(backup.slice(prefix.length));
}

// Persist intent before moving the only copy of a wallpaper. There is at
// most one such move per data directory while the disk lease is held.
function moveIntent(dataDir: string) {
  return path.join(dataDir, ".online-install-move.json");
}

async function recoverInterruptedMove(dataDir: string): Promise<void> {
  const marker = moveIntent(dataDir);
  const raw = await fsp.readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return;
  const record: PendingOnlineInstallRecord = JSON.parse(raw);
  if (record?.schema !== "beauticode.online-install-journal/v1" ||
      typeof record.requestId !== "string" || typeof record.file !== "string" ||
      typeof record.skinId !== "string" || !record.backupPath ||
      !isJournalTarget(path.join(dataDir, "themes"), record)) {
    throw new SkinCatalogError("在线安装中断记录无效，请先检查备份。");
  }
  const backup = await fsp.lstat(record.backupPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (backup) {
    if (!backup.isFile()) throw new SkinCatalogError("在线安装备份无法核对。");
    const known = await readPendingJournal(dataDir);
    if (!known.some(item => item.requestId === record.requestId && item.backupPath === record.backupPath)) {
      if (!fs.existsSync(record.file)) {
        // Never replace a file recreated between the check and the restore.
        await fsp.link(record.backupPath, record.file);
        await fsp.unlink(record.backupPath);
      } else {
        // The process may have reached the renderer. Keep both versions.
        if (known.some(item => item.requestId === record.requestId)) throw new SkinCatalogError("恢复记录冲突。");
        await upsertPendingJournalRecord(dataDir, {
          ...record, state: "unknown-pending", fileIdentity: await installedFileIdentity(record.file),
          fileSha256: await sha256FileIfPresent(record.file),
        });
      }
    }
  }
  await fsp.unlink(marker);
}

/**
 * Idempotently reconcile pending/unconfirmed online skin installs on reconnect
 * or next startup. If host state cannot be read reliably (`stateReadable: false`),
 * conservatively preserves all files and backups without deleting anything.
 */
export async function reconcilePendingOnlineInstalls(
  options: ReconcilePendingOnlineInstallsOptions,
): Promise<ReconcilePendingOnlineInstallsResult> {
  return withInstallDiskLease(options.dataDir, () => withJournal(() => reconcileJournal(options)));
}

async function reconcileJournal(
  options: ReconcilePendingOnlineInstallsOptions,
): Promise<ReconcilePendingOnlineInstallsResult> {
  const records = await readPendingJournal(options.dataDir);
  if (records.length === 0) {
    return { reconciled: 0, keptActive: 0, restored: 0, removed: 0, preserved: 0 };
  }
  if (options.stateReadable === false) {
    return { reconciled: 0, keptActive: 0, restored: 0, removed: 0, preserved: records.length };
  }

  const existsSyncFn = options.fsOps?.existsSync ?? fs.existsSync;
  const renameFn = options.fsOps?.rename ?? fsp.rename;
  const rmFn = options.fsOps?.rm ?? fsp.rm;
  const themesDir = path.join(options.dataDir, "themes");

  const referenced = new Set<string>();
  if (typeof options.activeWallpaper === "string" && options.activeWallpaper.trim()) {
    referenced.add(normalizeOwnershipKey(options.activeWallpaper));
  }
  if (Array.isArray(options.knownThemePaths)) {
    for (const item of options.knownThemePaths) {
      if (typeof item === "string" && item.trim()) {
        referenced.add(normalizeOwnershipKey(item));
      }
    }
  }

  let reconciled = 0;
  let keptActive = 0;
  let restored = 0;
  let removed = 0;
  const remaining: PendingOnlineInstallRecord[] = [];

  for (const record of records) {
    const targetKey = normalizeOwnershipKey(record.file);
    if (activeTargetOwners.has(targetKey) || !isJournalTarget(themesDir, record)) {
      remaining.push(record);
      continue;
    }

    const backup = record.backupPath;
    const inUse = referenced.has(targetKey);
    const filePresent = existsSyncFn(record.file);
    // A path may already have been selected before the attempted update.
    // Conversely, even a readable snapshot can precede a late renderer commit.
    const rollback = record.state === "restore-failed" || record.state === "cleanup-failed";
    if (filePresent && (record.state === "restore-failed" ||
        (record.fileIdentity && await installedFileIdentity(record.file) !== record.fileIdentity))) {
      remaining.push(record);
      continue;
    }
    if ((!rollback && (!filePresent || !inUse)) ||
        (backup && referenced.has(normalizeOwnershipKey(backup)))) {
      remaining.push(record);
      continue;
    }
    if (filePresent && (!record.fileSha256 || await sha256FileIfPresent(record.file) !== record.fileSha256)) {
      // A newer install or an unreadable target must never be overwritten.
      remaining.push(record);
      continue;
    }
    try {
      if (rollback && backup) {
        // Atomic replacement also handles cleanup-failed without a second gap
        // between deleting the new file and restoring the user's only copy.
        if (!existsSyncFn(backup)) {
          remaining.push(record);
          continue;
        }
        await renameFn(backup, record.file);
        restored += 1;
      } else if (rollback && !inUse) {
        if (filePresent) {
          await rmFn(record.file, { force: true });
          if (existsSyncFn(record.file)) {
            remaining.push(record);
            continue;
          }
          removed += 1;
        }
      } else if (!rollback && record.state === "committed-backup-preserved") {
        if (backup) await rmFn(backup, { force: true });
        keptActive += 1;
      } else {
        remaining.push(record);
        continue;
      }
      reconciled += 1;
    } catch {
      remaining.push(record);
    }
  }

  await writePendingJournal(options.dataDir, remaining);
  return {
    reconciled,
    keptActive,
    restored,
    removed,
    preserved: remaining.length,
  };
}

class ApplyWaitTimeoutError extends SkinCatalogError {
  readonly isApplyTimeout = true;
  constructor(message: string) {
    super(message);
    this.name = "ApplyWaitTimeoutError";
  }
}

async function runApplyWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  onTimeout: (err: Error) => void,
): Promise<T> {
  // Prevent late unhandled rejections if the outer timeout wins the race.
  work.catch(() => {});
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new ApplyWaitTimeoutError(timeoutMessage);
          onTimeout(err);
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Shared rollback-safe online skin installer for state-file hosts
 * (WorkBuddy, Cursor, Doubao, DoubaoWork):
 * Distinguishes not-dispatched, confirmed-not-committed, committed,
 * unknown-pending and confirmed-rolled-back outcomes. Never deletes or
 * overwrites a target file once apply() is dispatched unless non-commit or
 * renderer rollback is explicitly confirmed, never claims rolledBack when
 * file cleanup fails, and records a journal for idempotent reconnect recovery.
 */
export async function installApprovedSkinToStateHost(
  options: InstallApprovedSkinToStateHostOptions,
): Promise<{
  ok: true;
  skin: ApprovedSkin;
  file: string;
  requestId: string;
  message: string;
}> {
  assertSafeSkinId(options.skinId);
  return withInstallDiskLease(options.dataDir, () => installWithLease(options));
}

async function installWithLease(options: InstallApprovedSkinToStateHostOptions) {
  const skinId = options.skinId;
  const requestId =
    options.requestId || `online-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const existsSyncFn = options.fsOps?.existsSync ?? fs.existsSync;
  const mkdirFn = options.fsOps?.mkdir ?? fsp.mkdir;
  const renameFn = options.fsOps?.rename ?? fsp.rename;
  const rmFn = options.fsOps?.rm ?? fsp.rm;

  const checkAlive = () => {
    if (options.signal?.aborted) throw new SkinCatalogError("操作已取消。");
    if (options.isCurrent && !options.isCurrent()) {
      throw new SkinCatalogError("窗口连接已失效，请重试。");
    }
  };

  // Phase 1: Metadata & Download (separate timeout / stall detection; target
  // file is never touched in this phase).
  const downloadSignals: AbortSignal[] = [];
  if (options.signal) downloadSignals.push(options.signal);
  if (Number.isFinite(options.downloadTimeoutMs) && (options.downloadTimeoutMs ?? 0) > 0) {
    downloadSignals.push(AbortSignal.timeout(Number(options.downloadTimeoutMs)));
  }
  const downloadSignal = downloadSignals.length > 1
    ? AbortSignal.any(downloadSignals)
    : downloadSignals[0];

  let skin: ApprovedSkin;
  let download: SkinCatalogDownload;
  try {
    checkAlive();
    skin = options.cachedSkin && options.cachedSkin.id === skinId
      ? options.cachedSkin
      : await getApprovedSkin(skinId, {
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(downloadSignal ? { signal: downloadSignal } : {}),
        });
    checkAlive();
    download = await downloadApprovedAsset(skin, skin.type, {
      directory: path.join(options.dataDir, "tmp", "gallery"),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(downloadSignal ? { signal: downloadSignal } : {}),
      ...(options.stallTimeoutMs ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "外部皮肤下载失败。";
    throw new OnlineSkinInstallError(msg, {
      phase: "download",
      commitState: "not-dispatched",
      applied: false,
      rolledBack: true,
      pendingVerify: false,
      requestId,
    });
  }

  const persistentDir = path.join(options.dataDir, "themes");
  let persistent = path.join(persistentDir, `${skin.sourceSkinId}${path.extname(download.filePath)}`);
  let persistentKey = normalizeOwnershipKey(persistent);
  let moveRecorded = false;
  let backup = `${persistent}.previous-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

  // Explicit lifecycle & ownership flags:
  // - claimedOwnership: activeTargetOwners registered this requestId for `persistent`
  // - movedPreviousToBackup: `backup` holds the user's pre-existing file
  // - installedTarget: THIS operation placed the new file at `persistent`
  // - applyDispatched: host apply() was invoked (renderer may have selected or may commit late)
  // - applyCommitted: host apply() resolved cleanly
  let claimedOwnership = false;
  let movedPreviousToBackup = false;
  let installedTarget = false;
  let installedSha256: string | undefined;
  let installedIdentity: string | undefined;
  let applyDispatched = false;
  let applyWork: Promise<void> | undefined;
  let applyCommitted = false;
  let backupPreserved = false;
  let committed = false;
  let phase: OnlineSkinInstallPhase = "backup";

  const ownsTarget = () =>
    claimedOwnership && activeTargetOwners.get(persistentKey) === requestId;

  const cleanupAndRestoreConfirmed = async (
    baseMsg: string,
    reportPhase: OnlineSkinInstallPhase,
  ): Promise<never> => {
    // If nothing on disk was touched yet (e.g. disconnected before backup rename),
    // the pre-existing file is completely untouched and safe.
    if (!installedTarget && !movedPreviousToBackup) {
      throw new OnlineSkinInstallError(baseMsg, {
        phase: reportPhase,
        commitState: "not-dispatched",
        applied: false,
        rolledBack: true,
        pendingVerify: false,
        recoveryPending: false,
        requestId,
      });
    }
    // Renderer non-commit does not establish filesystem ownership. Other
    // runners and native clients do not share this process's owner map.
    const replacedOnDisk = existsSyncFn(persistent) && (!installedTarget ||
      !installedIdentity || await installedFileIdentity(persistent) !== installedIdentity);
    if (!ownsTarget() || replacedOnDisk) {
      // A newer operation has taken ownership of `persistent`; never delete or
      // overwrite the newer operation's target file.
      if (movedPreviousToBackup) {
        backupPreserved = true;
        await upsertPendingJournalRecord(options.dataDir, {
          schema: "beauticode.online-install-journal/v1",
          requestId,
          skinId,
          file: persistent,
          fileSha256: installedSha256,
          fileIdentity: installedIdentity,
          backupPath: backup,
          createdAt: new Date().toISOString(),
          state: "unknown-pending",
        });
      }
      throw new OnlineSkinInstallError(baseMsg, {
        phase: reportPhase,
        commitState: "unknown-pending",
        applied: false,
        rolledBack: false,
        pendingVerify: true,
        recoveryPending: movedPreviousToBackup,
        requestId,
        file: persistent,
        ...(movedPreviousToBackup ? { backupPath: backup } : {}),
      });
    }

    if (installedTarget) {
      let removeFailed = false;
      try {
        await rmFn(persistent, { force: true });
      } catch {
        removeFailed = true;
      }
      if (removeFailed || existsSyncFn(persistent)) {
        backupPreserved = movedPreviousToBackup;
        await upsertPendingJournalRecord(options.dataDir, {
          schema: "beauticode.online-install-journal/v1",
          requestId,
          skinId,
          file: persistent,
          fileSha256: installedSha256,
          fileIdentity: installedIdentity,
          backupPath: movedPreviousToBackup ? backup : null,
          createdAt: new Date().toISOString(),
          state: "cleanup-failed",
        });
        throw new OnlineSkinInstallError(
          "外部皮肤未提交，但清理写入文件失败；已保留恢复记录，请稍后重试或检查文件占用。",
          {
            phase: "cleanup-failed",
            commitState: "unknown-pending",
            applied: false,
            rolledBack: false,
            pendingVerify: true,
            recoveryPending: true,
            requestId,
            file: persistent,
            ...(movedPreviousToBackup ? { backupPath: backup } : {}),
          },
        );
      }
    }

    if (movedPreviousToBackup) {
      try {
        await renameFn(backup, persistent);
      } catch {
        backupPreserved = true;
        await upsertPendingJournalRecord(options.dataDir, {
          schema: "beauticode.online-install-journal/v1",
          requestId,
          skinId,
          file: persistent,
          fileSha256: installedSha256,
          fileIdentity: installedIdentity,
          backupPath: backup,
          createdAt: new Date().toISOString(),
          state: "restore-failed",
        });
        throw new OnlineSkinInstallError(
          "外部皮肤应用失败且无法自动还原原壁纸文件，已保留备份文件。",
          {
            phase: "restore-failed",
            commitState: "unknown-pending",
            applied: false,
            rolledBack: false,
            pendingVerify: true,
            recoveryPending: true,
            requestId,
            file: persistent,
            backupPath: backup,
          },
        );
      }
    }

    throw new OnlineSkinInstallError(baseMsg, {
      phase: reportPhase,
      commitState: "confirmed-rolled-back",
      applied: false,
      rolledBack: true,
      pendingVerify: false,
      recoveryPending: false,
      requestId,
    });
  };

  try {
    checkAlive();
    await mkdirFn(persistentDir, { recursive: true });
    await withJournal(async () => {
      if (activeTargetOwners.has(persistentKey)) {
        throw new SkinCatalogError("该皮肤正在安装，请稍后重试。");
      }
      // Fail before moving a user file if previous recovery data is unreadable.
      const pending = await readPendingJournal(options.dataDir);
      if (pending.some(item => item.requestId === requestId)) {
        throw new SkinCatalogError("该请求已有待核对的恢复记录，请先完成核对。");
      }
      if (options.versionedTarget || pending.some(item => item.state === "unknown-pending" &&
          normalizeOwnershipKey(item.file) === persistentKey)) {
        // A late renderer may still open the prior path. Give this request its
        // own immutable target rather than changing the bytes under that path.
        const ext = path.extname(persistent);
        persistent = persistent.slice(0, -ext.length) + ".install-" + crypto.randomBytes(8).toString("hex") + ext;
        if (existsSyncFn(persistent)) throw new SkinCatalogError("皮肤文件已存在，请重试。");
        persistentKey = normalizeOwnershipKey(persistent);
        backup = persistent + ".previous-" + process.pid + "-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex");
      }
      activeTargetOwners.set(persistentKey, requestId);
    });
    claimedOwnership = true;
    if (existsSyncFn(persistent)) {
      const intent: PendingOnlineInstallRecord = {
        schema: "beauticode.online-install-journal/v1", requestId, skinId,
        file: persistent, backupPath: backup, createdAt: new Date().toISOString(), state: "unknown-pending",
      };
      await fsp.writeFile(moveIntent(options.dataDir), JSON.stringify(intent), { flag: "wx", mode: 0o600, flush: true });
      moveRecorded = true;
      await renameFn(persistent, backup);
      movedPreviousToBackup = true;
    }

    phase = "replace";
    checkAlive();
    await renameFn(download.filePath, persistent);
    installedTarget = true;
    installedIdentity = await installedFileIdentity(persistent);
    installedSha256 = await sha256FileIfPresent(persistent);

    phase = "apply";
    checkAlive();
    const applyTimeoutMs =
      options.applyTimeoutMs !== undefined ? options.applyTimeoutMs : DEFAULT_APPLY_TIMEOUT_MS;
    const applyController = new AbortController();
    const onOuterAbort = () => applyController.abort(options.signal?.reason ?? new SkinCatalogError("操作已取消。"));
    if (options.signal) {
      if (options.signal.aborted) onOuterAbort();
      else options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      applyDispatched = true;
      applyWork = options.apply({
        file: persistent,
        name: skin.name,
        skin,
        requestId,
        signal: applyController.signal,
        provenance: {
          source: skin.source,
          sourceSkinId: skin.sourceSkinId,
          sourceVersion: skin.sourceVersion,
        },
      });
      await runApplyWithTimeout(
        applyWork,
        applyTimeoutMs,
        "应用外部皮肤到宿主超时。",
        (timeoutErr) => {
          applyController.abort(timeoutErr);
        },
      );
    } finally {
      options.signal?.removeEventListener("abort", onOuterAbort);
    }
    applyCommitted = true;

    phase = "post-apply";
    checkAlive();
    await options.onApplied?.({ file: persistent, skin });
    committed = true;
    return {
      ok: true as const,
      skin,
      file: persistent,
      requestId,
      message: options.hostLabel
        ? `已下载并应用「${skin.name}」到 ${options.hostLabel}。`
        : `已下载并应用「${skin.name}」。`,
    };
  } catch (error) {
    const baseMsg = error instanceof Error ? error.message : "外部皮肤安装失败。";

    // Case A: apply() resolved cleanly and selected `persistent`, then post-apply failed.
    if (applyCommitted) {
      let rendererRolledBack = false;
      if (typeof options.rollbackApply === "function") {
        try {
          await options.rollbackApply({
            file: persistent,
            hadPrevious: movedPreviousToBackup,
            skin,
          });
          rendererRolledBack = true;
        } catch {
          rendererRolledBack = false;
        }
      }
      if (!rendererRolledBack) {
        if (movedPreviousToBackup) {
          backupPreserved = true;
          await upsertPendingJournalRecord(options.dataDir, {
            schema: "beauticode.online-install-journal/v1",
            requestId,
            skinId,
            file: persistent,
            fileSha256: installedSha256,
            fileIdentity: installedIdentity,
            backupPath: backup,
            createdAt: new Date().toISOString(),
            state: "committed-backup-preserved",
          });
        }
        throw new OnlineSkinInstallError(
          "新皮肤已应用到宿主，但后续确认或连接中断；已保留新文件以避免背景失效。",
          {
            phase: "post-apply",
            commitState: "committed",
            applied: true,
            rolledBack: false,
            pendingVerify: false,
            recoveryPending: movedPreviousToBackup,
            requestId,
            file: persistent,
            ...(movedPreviousToBackup ? { backupPath: backup } : {}),
          },
        );
      }
      return await cleanupAndRestoreConfirmed(baseMsg, "post-apply");
    }

    // Case B: apply() was already dispatched and timed out, disconnected, or threw.
    // Timeout/disconnect/exception alone NEVER proves the renderer did not select
    // `persistent` (or will not commit it late). Only delete/restore if non-commit
    // is explicitly confirmed!
    if (applyDispatched) {
      let verifiedState: "committed" | "not-committed" | "unknown" = "unknown";
      if (isExplicitNotCommittedError(error)) {
        verifiedState = "not-committed";
      } else if (typeof options.verifyApplied === "function") {
        try {
          const checked = await options.verifyApplied({ file: persistent, requestId, skin });
          if (checked === "committed" || checked === "not-committed") {
            verifiedState = checked;
          }
        } catch {
          verifiedState = "unknown";
        }
      }

      if (verifiedState === "committed") {
        if (movedPreviousToBackup) {
          backupPreserved = true;
          await upsertPendingJournalRecord(options.dataDir, {
            schema: "beauticode.online-install-journal/v1",
            requestId,
            skinId,
            file: persistent,
            fileSha256: installedSha256,
            fileIdentity: installedIdentity,
            backupPath: backup,
            createdAt: new Date().toISOString(),
            state: "committed-backup-preserved",
          });
        }
        throw new OnlineSkinInstallError(
          "新皮肤已应用到宿主，但确认回执中断；已保留新文件，请刷新确认当前背景。",
          {
            phase: "post-apply",
            commitState: "committed",
            applied: true,
            rolledBack: false,
            pendingVerify: false,
            recoveryPending: movedPreviousToBackup,
            requestId,
            file: persistent,
            ...(movedPreviousToBackup ? { backupPath: backup } : {}),
          },
        );
      }

      if (verifiedState === "not-committed") {
        return await cleanupAndRestoreConfirmed(baseMsg, "apply");
      }

      // Unknown outcome: conservatively keep `persistent` and `backup` (if any),
      // write reconciliation journal, and report pendingVerify without claiming rollback!
      if (ownsTarget()) {
        backupPreserved = movedPreviousToBackup;
        await upsertPendingJournalRecord(options.dataDir, {
          schema: "beauticode.online-install-journal/v1",
          requestId,
          skinId,
          file: persistent,
          fileSha256: installedSha256,
          fileIdentity: installedIdentity,
          backupPath: movedPreviousToBackup ? backup : null,
          createdAt: new Date().toISOString(),
          state: "unknown-pending",
        });
      }
      const timedOut = error instanceof ApplyWaitTimeoutError;
      if (timedOut && applyWork) {
        // A late acknowledgement can authorize a future backup cleanup, but
        // must never perform file operations or recreate a superseded record.
        void applyWork.then(() => withInstallDiskLease(options.dataDir, () => withJournal(async () => {
          const records = await readPendingJournal(options.dataDir);
          const own = records.find((item) => item.requestId === requestId &&
            item.file === persistent && item.backupPath === (movedPreviousToBackup ? backup : null) &&
            item.state === "unknown-pending");
          if (!own) return;
          own.state = "committed-backup-preserved";
          await writePendingJournal(options.dataDir, records);
        }))).catch(() => {});
      }
      const unknownMsg = timedOut
        ? "皮肤应用请求已派发，但等待宿主确认超时；已保留文件以防背景失效，请刷新或重连后核实当前背景。"
        : "皮肤应用请求已派发，但未收到宿主最终确认；已保留文件以防背景失效，请刷新或重连后核实当前背景。";
      throw new OnlineSkinInstallError(unknownMsg, {
        phase: "apply-unknown",
        commitState: "unknown-pending",
        applied: false,
        rolledBack: false,
        pendingVerify: true,
        recoveryPending: true,
        requestId,
        file: persistent,
        ...(movedPreviousToBackup ? { backupPath: backup } : {}),
      });
    }

    // Case C: Failed before apply() was dispatched (backup or replace phase).
    return await cleanupAndRestoreConfirmed(baseMsg, phase);
  } finally {
    await rmFn(download.tempDir, { recursive: true, force: true }).catch(() => {});
    try {
      if (committed && movedPreviousToBackup && !backupPreserved && ownsTarget()) {
        try {
          await rmFn(backup, { force: true });
        } catch {
          await upsertPendingJournalRecord(options.dataDir, {
            schema: "beauticode.online-install-journal/v1", requestId, skinId, file: persistent,
            fileSha256: installedSha256, fileIdentity: installedIdentity, backupPath: backup,
            createdAt: new Date().toISOString(), state: "committed-backup-preserved",
          });
        }
      }
    } finally {
      if (ownsTarget()) activeTargetOwners.delete(persistentKey);
      // A failed journal publication must leave the intent for the next run.
      if (moveRecorded) {
        const persisted = !existsSyncFn(backup) || await readPendingJournal(options.dataDir)
          .then(rows => rows.some(row => row.backupPath === backup && row.requestId === requestId), () => false);
        if (persisted) await fsp.unlink(moveIntent(options.dataDir)).catch(() => {});
      }
    }
  }
}
