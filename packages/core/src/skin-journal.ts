import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createSerialTaskQueue } from "./serial-task.js";
import { acquireFileLock } from "./file-lock.js";
import { type ApprovedSkin, SkinCatalogError, OnlineSkinInstallError, type FetchImpl, isSafeSkinId } from "./skin-source.js";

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
  restoreProof?: string;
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
export const activeTargetOwners = new Map<string, string>();
// Only guard local journal transactions and ownership changes. Never hold
// the queue across a download, renderer callback, or cancellation.
export const withJournal = createSerialTaskQueue();

// Serialize calls in one process, and reject an independently started runner
// before it can move files or overwrite another runner's recovery journal.
const diskQueues = new Map<string, { count: number; run: ReturnType<typeof createSerialTaskQueue> }>();
export function withInstallDiskLease<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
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

export function normalizeOwnershipKey(filePath: string): string {
  const resolved = path.resolve(String(filePath || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function journalPathFor(dataDir: string): string {
  return path.join(dataDir, "themes", ONLINE_INSTALL_JOURNAL_FILE);
}

export async function sha256FileIfPresent(filePath: string): Promise<string | undefined> {
  try {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

// A retry of the same download can have identical bytes but a new owner.
export async function installedFileIdentity(file: string): Promise<string | undefined> {
  try {
    const stat = await fsp.lstat(file, { bigint: true });
    if (stat.isFile()) return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(":");
  } catch {
    // Never use a failed stat to authorize replacing another file.
  }
  return undefined;
}

// A rename can change ctime. Require the same underlying regular file and
// contents when finishing a restore whose final journal write was interrupted.
async function restoreProof(file: string): Promise<string | undefined> {
  const stat = await fsp.lstat(file, { bigint: true }).catch(() => null);
  if (!stat?.isFile() || !stat.ino) return undefined;
  const hash = await sha256FileIfPresent(file);
  return hash && [stat.dev, stat.ino, stat.birthtimeNs, stat.size, hash].join(":");
}

export async function readPendingJournal(dataDir: string): Promise<PendingOnlineInstallRecord[]> {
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

export async function writePendingJournal(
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

export async function upsertPendingJournalRecord(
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
export function moveIntent(dataDir: string) {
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

  for (const [index, record] of records.entries()) {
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
    if (rollback && backup && record.restoreProof && !existsSyncFn(backup) && filePresent &&
        await restoreProof(record.file) === record.restoreProof) {
      reconciled += 1;
      continue;
    }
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
        const proof = await restoreProof(backup);
        if (!proof || (record.restoreProof && record.restoreProof !== proof)) {
          remaining.push(record);
          continue;
        }
        if (!record.restoreProof) {
          const prepared = { ...record, restoreProof: proof };
          await writePendingJournal(options.dataDir, [...remaining, prepared, ...records.slice(index + 1)]);
          record.restoreProof = proof;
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
