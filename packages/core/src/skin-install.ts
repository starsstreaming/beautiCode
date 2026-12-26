import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DEFAULT_APPLY_TIMEOUT_MS, type ApprovedSkin, type SkinCatalogDownload, SkinCatalogError, type OnlineSkinInstallPhase, isExplicitNotCommittedError, OnlineSkinInstallError, getApprovedSkin, downloadApprovedAsset } from "./skin-source.js";
import { type InstallApprovedSkinToStateHostOptions, type PendingOnlineInstallRecord, activeTargetOwners, withJournal, withInstallDiskLease, normalizeOwnershipKey, sha256FileIfPresent, installedFileIdentity, readPendingJournal, writePendingJournal, upsertPendingJournalRecord, moveIntent } from "./skin-journal.js";
import { ApplyWaitTimeoutError, runApplyWithTimeout } from "./skin-apply.js";

export async function installWithLease(options: InstallApprovedSkinToStateHostOptions) {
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
