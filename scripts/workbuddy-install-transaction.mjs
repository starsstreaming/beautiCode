import fs from 'node:fs';
import path from 'node:path';
import { readOwnedFile, replaceOwnedFile, undoFileChange } from './owned-file.mjs';
import { RUNTIME_SCHEMA, renderWindowsStartupVbs } from './portable-runtime.mjs';
import {
  ownsRunner, readWorkBuddyGuardian, stopFailedGuardian, waitForWorkBuddyGuardian,
} from './workbuddy-guardian.mjs';

export function parseWorkBuddyPort(text) {
  let value;
  try { value = JSON.parse(text)?.port; }
  catch { return null; }
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function restoreLauncher(runtime, before, expectedLauncher) {
  const current = readOwnedFile(runtime.launcher);
  if (current !== before.launcher) {
    undoFileChange(runtime.launcher, before.launcher, expectedLauncher, before.launcherMode);
  } else if (current !== null && current === expectedLauncher && process.platform !== 'win32') {
    const mode = fs.statSync(runtime.launcher).mode & 0o777;
    if (mode === before.launcherMode) return;
    if (mode !== 0o755 && mode !== (0o666 & ~process.umask())) {
      throw new Error('Launcher mode changed externally; preserved.');
    }
    fs.chmodSync(runtime.launcher, before.launcherMode);
  }
}

function restorePointer(runtime, before) {
  const current = readOwnedFile(runtime.pointerPath);
  if (current === before.pointer) return;
  if (JSON.parse(current)?.version !== runtime.version) throw new Error('Runtime changed externally.');
  replaceOwnedFile(runtime.pointerPath, current, before.pointer);
}

async function restartPreviousGuardian(deps, before, previous) {
  const { runtime, platform, startupVbs, portFile, pidFile } = deps;
  const pointer = JSON.parse(before.pointer);
  const port = parseWorkBuddyPort(before.port);
  if (!port || !before.launcher || pointer?.schema !== RUNTIME_SCHEMA || pointer.host !== 'workbuddy' ||
      pointer.entrypoint !== 'scripts/wb-cdp-runner.mjs' || typeof pointer.version !== 'string' ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(pointer.version)) {
    throw new Error('无法确认旧版 WorkBuddy 启动配置，已跳过自动重启。');
  }

  // The PID file identifies a running instance. Never use it as a command to execute.
  const activeRoot = path.join(runtime.hostRoot, 'versions', pointer.version);
  const restored = { ...runtime, activeRoot, version: pointer.version, entrypoint: pointer.entrypoint };
  if (!ownsRunner(restored, previous.record, platform) ||
      readOwnedFile(runtime.pointerPath) !== before.pointer || readOwnedFile(runtime.launcher) !== before.launcher ||
      readOwnedFile(portFile) !== before.port || readOwnedFile(pidFile) !== null ||
      (platform === 'win32' && readOwnedFile(startupVbs) !== renderWindowsStartupVbs({
        launcher: runtime.launcher, args: ['--watchdog'],
      }))) {
    throw new Error('旧版 WorkBuddy 守护与恢复后的配置不一致，已跳过自动重启。');
  }
  const startedAt = Date.now();
  await deps.startDaemon(restored, String(port));
  await waitForWorkBuddyGuardian(restored, deps, startedAt, previous.current);
}

/** Commit only once the new watchdog has registered and survived a second identity probe. */
export async function commitWorkbuddyInstall(options) {
  const { runtime, portFile, portText, install, activate, discard } = options;
  let { expectedLauncher } = options;
  const record = options.platform === 'win32' ? options.executableRecord : undefined;
  let before, recordText;
  try {
    if (typeof expectedLauncher === 'function') expectedLauncher = expectedLauncher();
    const launcher = readOwnedFile(runtime.launcher);
    before = {
      launcher,
      launcherMode: launcher === null ? undefined : fs.statSync(runtime.launcher).mode & 0o777,
      pointer: readOwnedFile(runtime.pointerPath),
      port: readOwnedFile(portFile),
      executable: record ? readOwnedFile(record.file) : null,
    };
    if (record) {
      const executable = record.resolve();
      recordText = executable ? JSON.stringify({
        schema: "beauticode.host-executable/v1", host: "workbuddy", path: executable,
      }) + '\n' : null;
    }
  } catch (error) {
    await discard();
    throw error;
  }
  const deps = { ...options, pidFile: options.pidFile ?? path.join(path.dirname(portFile), 'wb-runner.pid') };
  let wiring, previous, startedAt;
  let portAttempted = false, activationAttempted = false, recordAttempted = false;
  try {
    if (record && before.executable !== recordText) {
      // Use the same compare-and-replace protocol as other owned files.
      // Include registry detection in the rollback of a failed install.
      recordAttempted = true;
      replaceOwnedFile(record.file, before.executable, recordText);
    }
    wiring = await install();
    portAttempted = true;
    replaceOwnedFile(portFile, before.port, portText);
    activationAttempted = true;
    await activate();
    previous = readWorkBuddyGuardian(deps, true);
    await deps.stopManagedDaemon({ ...deps, expectedOwnerText: previous?.text });
    startedAt = Date.now();
    await deps.startDaemon(runtime, deps.port);
    await waitForWorkBuddyGuardian(runtime, deps, startedAt, previous?.current);
  } catch (error) {
    const errors = [];
    for (const undo of [
      () => startedAt !== undefined && stopFailedGuardian(runtime, deps, startedAt),
      () => activationAttempted && restorePointer(runtime, before),
      () => activationAttempted && restoreLauncher(runtime, before, expectedLauncher),
      () => portAttempted && undoFileChange(portFile, before.port, portText),
      () => wiring?.rollback(),
      () => recordAttempted && undoFileChange(record.file, before.executable, recordText),
    ]) {
      try { await undo(); } catch (restoreError) { errors.push(restoreError); }
    }
    // A concurrent edit or an uncertain shutdown must never start a second watchdog.
    if (!errors.length && startedAt !== undefined && previous) {
      try { await restartPreviousGuardian(deps, before, previous); }
      catch (restartError) { errors.push(restartError); }
    }
    if (!errors.length) {
      try { await discard(); } catch (discardError) { errors.push(discardError); }
    }
    if (errors.length) {
      throw new AggregateError([error, ...errors], 'WorkBuddy 安装失败，自动恢复未完成，已保留运行文件和记录。');
    }
    if (startedAt !== undefined) {
      deps.log?.(previous
        ? '已恢复安装前的配置，并确认旧版 WorkBuddy 守护重新运行。'
        : '已恢复安装前的配置，未启动额外的 WorkBuddy 守护。');
    }
    throw error;
  }
}
