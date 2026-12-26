import { type ApprovedSkin, assertSafeSkinId } from "./skin-source.js";
import { type InstallApprovedSkinToStateHostOptions, withInstallDiskLease } from "./skin-journal.js";
import { installWithLease } from "./skin-install.js";

export { SKIN_CENTER_ORIGIN, SKIN_ID_PATTERN, type SkinAssetPart, type ApprovedSkin, type SkinCatalogDownload, SkinCatalogError, type OnlineSkinInstallPhase, type OnlineSkinCommitState, markNotCommittedError, OnlineSkinInstallError, isSafeSkinId, parseApprovedSkin, parseApprovedSkinCatalog, listApprovedSkins, getApprovedSkin, downloadApprovedAsset } from "./skin-source.js";
export { type InstallApprovedSkinFsOps, type InstallApprovedSkinToStateHostOptions, type PendingOnlineInstallRecord, type ReconcilePendingOnlineInstallsOptions, type ReconcilePendingOnlineInstallsResult, reconcilePendingOnlineInstalls } from "./skin-journal.js";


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
