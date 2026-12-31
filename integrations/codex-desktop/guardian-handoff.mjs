import { UPGRADE_LOCK_STALE_MS, PENDING_HANDOFF_MS } from "./guardian-command.mjs";
import { inspectCodexGuardianLock, recoverStaleCodexLock, lockCore, removeObservedLock } from "./guardian-lock.mjs";
import { managedRootsFor, stopInstalledCodexGuardiansVerified } from "./guardian-process.mjs";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export async function acquireUpgradeLock(lockPath, { staleMs = UPGRADE_LOCK_STALE_MS } = {}) {
  const { acquireFileLock } = await lockCore();
  try {
    const lease = await acquireFileLock(lockPath, { purpose: "Codex upgrade", staleMs });
    return { nonce: lease.owner.nonce, release: lease.release };
  } catch (error) {
    if (/^Another Codex upgrade /.test(error?.message)) return null;
    throw error;
  }
}

async function confirmGuardian(file, roots, probes, expectedGuardian, sleep) {
  if (!file) return "guardian-lock-unavailable";
  const pause = sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = probes.now() + 12_000;
  let previous;
  for (let i = 0; i < 30 && probes.now() < deadline; i++) {
    if (i) await pause(300);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat) { previous = undefined; continue; }
    if (!stat.isFile() || stat.size > 16384) return "guardian-lock-unverified";
    const lease = await inspectCodexGuardianLock(file, roots, { ...probes, expectedGuardian });
    if (lease.reason === "guardian-version-mismatch") return lease.reason;
    if (lease.status !== "owned" || !/^[a-f0-9-]{16,80}$/i.test(lease.owner.nonce)) {
      previous = undefined;
      continue;
    }
    // Recheck the record after the OS lookup, which may outlive the owner.
    if (previous === lease.raw && await fs.readFile(file, "utf8").catch(() => null) === lease.raw) return null;
    previous = lease.raw;
  }
  return "guardian-start-unverified";
}

async function readPendingHandoff(filePath) {
  if (!filePath) return null;
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const startedAtMs = Number(parsed?.startedAtMs);
    const expiresAtMs = Number(parsed?.expiresAtMs);
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(expiresAtMs)) return null;
    return { startedAtMs, expiresAtMs, nonce: String(parsed?.nonce || "") };
  } catch {
    return null;
  }
}

async function writePendingHandoff(filePath, { now, windowMs }) {
  if (!filePath || windowMs <= 0) return null;
  const startedAtMs = now();
  const payload = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    startedAtMs,
    expiresAtMs: startedAtMs + windowMs,
  };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  await fs.writeFile(temp, `${JSON.stringify(payload)}\n`, "utf8");
  await fs.rename(temp, filePath).catch(async (error) => {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  });
  return payload;
}

/**
 * Atomic upgrade handoff:
 *   1. Serialize concurrent upgrades via upgrade.lock.
 *   2. Check guardian.lock and pending startup handoff BEFORE terminating anything.
 *   3. Stop old managed guardians with generation+entrypoint verification and confirm exit.
 *   4. Reclaim only confirmed-stale locks, refusing live/fresh-partial/uncertain leases.
 *   5. Re-verify zero running guardians & record bounded startup handoff before launching.
 */
export async function handoffCodexGuardian(opts) {
  const {
    helperHome,
    stableHostRoot = helperHome,
    extraRoots = [],
    namespaceLock,
    guardianLock,
    upgradeLock = guardianLock ? path.join(path.dirname(guardianLock), "upgrade.lock") : null,
    handoffStatePath = guardianLock ? path.join(path.dirname(guardianLock), "handoff.json") : null,
    pendingHandoffMs = PENDING_HANDOFF_MS,
    activateRuntime,
    startGuardian,
    timeoutMs = 4_000,
    pollIntervalMs = 200,
    platform = process.platform,
    env = process.env,
    now = Date.now,
    sleep,
    listProcesses,
    killProcess,
    excludePids,
    pidAlive: aliveFn,
    inspectProcess,
    commandLine,
    createdAtMs,
    freshPartialMs,
  } = opts;

  const roots = managedRootsFor(helperHome, stableHostRoot, extraRoots);
  const lockProbes = {
    now,
    platform,
    env,
    ...(aliveFn ? { pidAlive: aliveFn } : {}),
    ...(inspectProcess ? { inspectProcess } : {}),
    ...(commandLine ? { commandLine } : {}),
    ...(createdAtMs ? { createdAtMs } : {}),
    ...(freshPartialMs != null ? { freshPartialMs } : {}),
  };

  let upgradeLease = null;
  if (upgradeLock) {
    upgradeLease = await acquireUpgradeLock(upgradeLock);
    if (!upgradeLease) {
      return {
        started: false,
        status: "blocked",
        reason: "upgrade-in-progress",
        stoppedPids: [],
        remaining: [],
      };
    }
  }

  try {
    // Pre-stop lock & pending-start check: never kill processes while another
    // guardian is actively creating its lease or still booting from a recent handoff.
    if (guardianLock) {
      const preLease = await inspectCodexGuardianLock(guardianLock, roots, lockProbes);
      if (preLease.status === "fresh-partial" || preLease.status === "uncertain" || preLease.status === "invalid-path") {
        return {
          started: false,
          status: "uncertain",
          reason: preLease.reason || preLease.status,
          owner: preLease.owner,
          stoppedPids: [],
          remaining: [],
        };
      }
      if (handoffStatePath) {
        const pending = await readPendingHandoff(handoffStatePath);
        if (pending) {
          if (preLease.status !== "owned" && now() < pending.expiresAtMs) {
            return {
              started: false,
              status: "blocked",
              reason: "guardian-starting",
              stoppedPids: [],
              remaining: [],
            };
          }
          // Guardian either acquired its lease ("owned") or the boot window expired.
          await fs.rm(handoffStatePath, { force: true }).catch(() => {});
        }
      }
    }

    await opts.beforeStop?.();
    const stopResult = await stopInstalledCodexGuardiansVerified(helperHome, stableHostRoot, {
      onStopped: opts.onStopped,
      extraRoots,
      timeoutMs,
      pollIntervalMs,
      platform,
      env,
      now,
      sleep,
      listProcesses,
      killProcess,
      inspectProcess,
      excludePids,
    });
    if (stopResult.status !== "stopped") {
      return {
        started: false,
        status: stopResult.status,
        reason: stopResult.reason,
        stoppedPids: stopResult.stoppedPids,
        remaining: stopResult.remaining,
      };
    }

    if (namespaceLock) {
      await recoverStaleCodexLock(namespaceLock, roots, lockProbes).catch(() => false);
      if (await fs.lstat(namespaceLock).then(() => true, error => error.code !== "ENOENT")) {
        return { started: false, status: "uncertain", reason: "injector-lease-present",
          stoppedPids: stopResult.stoppedPids, remaining: [] };
      }
    }

    if (guardianLock) {
      const leaseState = await inspectCodexGuardianLock(guardianLock, roots, lockProbes);
      if (leaseState.status === "owned") {
        return {
          started: false,
          status: "still-running",
          reason: "guardian-lease-owned",
          owner: leaseState.owner,
          stoppedPids: stopResult.stoppedPids,
          remaining: [],
        };
      }
      if (leaseState.status === "fresh-partial" || leaseState.status === "uncertain" || leaseState.status === "invalid-path") {
        return {
          started: false,
          status: "uncertain",
          reason: leaseState.reason || leaseState.status,
          owner: leaseState.owner,
          stoppedPids: stopResult.stoppedPids,
          remaining: [],
        };
      }
      if (leaseState.status === "stale") {
        const reclaimed = await removeObservedLock(guardianLock, leaseState.raw);
        if (!reclaimed) {
          const after = await inspectCodexGuardianLock(guardianLock, roots, lockProbes);
          if (after.status !== "absent") {
            return {
              started: false,
              status: after.status === "owned" ? "still-running" : "uncertain",
              reason: after.reason || "guardian-lock-changed",
              owner: after.owner,
              stoppedPids: stopResult.stoppedPids,
              remaining: [],
            };
          }
        }
      }
    }

    // Final pre-launch verification: ensure no competing guardian appeared while
    // reclaiming stale locks, and fail closed if enumeration breaks.
    const verifyIdle = () => stopInstalledCodexGuardiansVerified(helperHome, stableHostRoot, {
      extraRoots,
      inspectOnly: true,
      timeoutMs: 0,
      pollIntervalMs,
      platform,
      env,
      now,
      sleep,
      listProcesses,
      inspectProcess,
      excludePids,
    });
    const recheck = await verifyIdle();
    if (recheck.status !== "stopped") {
      return {
        started: false,
        status: recheck.status,
        reason: recheck.status === "still-running" ? "guardian-reappeared" : recheck.reason,
        stoppedPids: stopResult.stoppedPids,
        remaining: recheck.remaining,
      };
    }

    const markPending = () => writePendingHandoff(handoffStatePath, {now, windowMs: pendingHandoffMs});
    let writtenHandoff;
    const start = async () => {
      writtenHandoff = await markPending();
      // Only an explicit refusal proves that no child was created. A thrown
      // error may instead mean that an already running child lost its reply.
      if (await startGuardian() !== false) return;
      if (writtenHandoff) {
        if ((await readPendingHandoff(handoffStatePath))?.nonce !== writtenHandoff.nonce) {
          throw new Error("守护启动记录已改变，未自动恢复");
        }
        await fs.unlink(handoffStatePath);
        writtenHandoff = null;
      }
      throw new Error("无法创建 Codex 守护进程");
    };
    try {
      await activateRuntime?.();
      await start();
    } catch (error) {
      // A failed spawn may already have created a child. Leave its pending
      // guard intact and never start another process in that case.
      if (opts.rollbackRuntime && !writtenHandoff) {
        try {
          const canResume = await opts.rollbackRuntime();
          if (canResume && stopResult.stoppedPids.length) {
            if ((await verifyIdle()).status !== "stopped" ||
                (guardianLock && (await inspectCodexGuardianLock(guardianLock, roots, lockProbes)).status !== "absent") ||
                (namespaceLock && await fs.lstat(namespaceLock).then(() => true, e => e.code !== "ENOENT")) ||
                await readPendingHandoff(handoffStatePath)) {
              throw new Error("无法确认守护已退出，未自动恢复");
            }
            await opts.verifyPrevious?.();
            await start();
          }
        } catch (rollback) {
          throw new AggregateError([error, rollback], `${error.message}；恢复未完成：${rollback.message}`);
        }
      }
      throw error;
    }
    if (opts.expectedGuardian) {
      const reason = await confirmGuardian(guardianLock, roots, lockProbes, opts.expectedGuardian, sleep);
      if (reason) return { started: false, status: "uncertain", reason, stoppedPids: stopResult.stoppedPids, remaining: [] };
    }
    return {
      started: true,
      status: "started",
      reason: "ok",
      stoppedPids: stopResult.stoppedPids,
      remaining: [],
    };
  } finally {
    await upgradeLease?.release();
  }
}
