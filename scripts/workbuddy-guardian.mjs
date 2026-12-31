import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { workbuddyWindowsPaths } from './workbuddy-windows-wiring.mjs';
import { beautiCodeLocalRoot, hostRuntimeRoot, stableRuntimeRoot, startDetachedLauncher, startWindowsStartupVbs } from './portable-runtime.mjs';
import { inspectWindowsProcess, isManagedWorkBuddyRunner, readGuardianProcess, readLinuxProcess } from './guardian-process.mjs';

const PLAT = process.platform;
const home = os.homedir();
export const RUNNER = fileURLToPath(new URL('./wb-cdp-runner.mjs', import.meta.url));
const xdgConfigHome = process.env.XDG_CONFIG_HOME;
const DATA_ROOT = PLAT === 'win32'
  ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  : PLAT === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : (xdgConfigHome && path.isAbsolute(xdgConfigHome)
      ? xdgConfigHome
      : path.join(os.homedir(), '.config'));
export const DATA_DIR = path.join(DATA_ROOT, 'beauticode');
export const STABLE_ROOT = stableRuntimeRoot(process.env, home);
export const STABLE_HOST_ROOT = hostRuntimeRoot(STABLE_ROOT, 'workbuddy');
// Linux uses the owner record that wb-cdp-runner --watchdog writes itself.
export const PID_FILE = PLAT === 'win32'
  ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'beauticode', 'wb-runner.pid')
  : PLAT === 'darwin'
    ? path.join(home, 'Library', 'Logs', 'beauticode-wb-runner.pid')
    : path.join(DATA_DIR, 'wb-runner.pid');

export const MAC_LOG = path.join(home, 'Library/Logs/beauticode-wb-runner.log');
export const STARTUP_VBS = workbuddyWindowsPaths(process.env, home).startup;
export const WIN_LOG = path.join(
  process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
  'beauticode', 'logs', 'wb-runner.log',
);
export const ENV_KEY = 'WORKBUDDY_REMOTE_DEBUGGING_PORT';
const WIN32_PID_MAX = 0xffffffff;

function spawnFailureDetail(result) {
  if (result?.error?.code) return String(result.error.code);
  if (result?.signal) return `signal ${result.signal}`;
  if (result?.error) return 'spawn error';
  return result?.status == null ? 'timed out or terminated' : `exit ${result.status}`;
}

export function findWindowsRunnerPids(nodeOnly = false, deps = {}) {
  const platform = deps.platform ?? PLAT;
  if (platform !== 'win32') return [];
  const runnerPath = deps.runner ?? RUNNER;
  const stableHostRoot = deps.stableHostRoot ?? STABLE_HOST_ROOT;
  const spawnSyncFn = deps.spawnSync ?? spawnSync;
  // Never trust a stale/reused PID file on Windows. Restrict discovery to the
  // exact runner path and watchdog mode, so install/uninstall cannot kill a
  // user's unrelated process (or WorkBuddy/Codex) after a PID was recycled.
  const runner = String(runnerPath).replace(/'/g, "''");
  const stable = String(stableHostRoot).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$runner='${runner}'`,
    `$stable='${stable}'`,
    '$needle=$runner.ToLowerInvariant(); $stableNeedle=$stable.ToLowerInvariant()',
    `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -match '${nodeOnly ? '^node(\\.exe)?$' : '^(node|powershell)(\\.exe)?$'}' -and $_.CommandLine -and ( $_.CommandLine.ToLowerInvariant().Contains($needle) -or $_.CommandLine.ToLowerInvariant().Contains($stableNeedle) ) -and $_.CommandLine -match '--watchdog' } | Select-Object -ExpandProperty ProcessId`,
  ].join('; ');
  const result = spawnSyncFn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { encoding: 'utf8', windowsHide: true, timeout: 8_000 });
  if (!result || result.error || result.signal || result.status !== 0) {
    throw new Error(`无法查询 WorkBuddy 守护进程（${spawnFailureDetail(result)}）。`);
  }
  if (typeof result.stdout !== 'string') {
    throw new Error('WorkBuddy 守护进程查询输出格式无效。');
  }
  const pids = [];
  for (const line of result.stdout.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pid = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : NaN;
    if (!Number.isInteger(pid) || pid <= 0 || pid > WIN32_PID_MAX) {
      throw new Error('WorkBuddy 守护进程查询输出格式无效。');
    }
    pids.push(pid);
  }
  return pids;
}

function readPidRecordText(pidFile, fsApi = fs) {
  try {
    const stat = fsApi.lstatSync(pidFile);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('WorkBuddy 守护 PID 记录不是常规文件；已保留并中止。');
    }
    return fsApi.readFileSync(pidFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function parseOwnerRecord(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const record = JSON.parse(text);
    return record && typeof record === 'object' && record.schema === 'beauticode.wb-runner/v1'
      ? record : null;
  } catch {
    return null;
  }
}

function isWindowsRunnerRecord(record, pidFile) {
  if (!record || typeof record.runner !== 'string' || typeof record.pidFile !== 'string') return false;
  const pid = Number(record.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid > WIN32_PID_MAX) return false;
  const timestamp = Number(record.createdAtMs) || Number(record.startedAtMs);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
  if (typeof record.image !== 'string' || !/^[a-zA-Z]:[\\/]/.test(record.image) || record.image.split(/[\\/]/).includes('..')) return false;
  const norm = (value) => path.win32.normalize(String(value || '')).toLowerCase();
  if (norm(record.pidFile) !== norm(pidFile)) return false;
  if (!/^[a-zA-Z]:[\\/]/.test(record.runner) || record.runner.split(/[\\/]/).includes('..')) return false;
  const recRunner = norm(record.runner);
  if (!recRunner.endsWith('\\scripts\\wb-cdp-runner.mjs')) return false;
  return true;
}

function requireProcessIdentity(proc, pid) {
  if (proc?.pid !== pid || !proc.image?.trim() || !proc.commandLine?.trim() ||
      !Number.isFinite(proc.createdAtMs) || proc.createdAtMs <= 0) {
    throw new Error('无法核实 WorkBuddy 守护进程，已保留记录。');
  }
}

export function readWorkBuddyGuardian(deps = {}, strict = false) {
  const platform = deps.platform ?? PLAT;
  if (platform !== 'win32' && platform !== 'linux') return null;
  const pidFile = deps.pidFile ?? PID_FILE;
  let text;
  try { text = readPidRecordText(pidFile, deps.fs); }
  catch (error) {
    if (strict) throw error;
    return null;
  }
  const record = parseOwnerRecord(text);
  const pid = Number(record?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > WIN32_PID_MAX) return null;
  let current;
  if (deps.readGuardianProcess) current = deps.readGuardianProcess(pid);
  else if (!strict) current = readGuardianProcess(pid);
  else if (platform === 'linux') current = readLinuxProcess(pid, { strict: true });
  else current = (deps.inspectWindowsProcess ?? inspectWindowsProcess)(pid, { spawnSync: deps.spawnSync }).process;
  // A CIM query can take seconds. A replacement owner invalidates this observation.
  if (strict && readPidRecordText(pidFile, deps.fs) !== text) {
    throw new Error('核验期间 WorkBuddy 守护记录已变更，已中止安装。');
  }
  if (current === null || current?.state === 'Z' || current?.state === 'X') return null;
  if (strict) requireProcessIdentity(current, pid);
  return isManagedWorkBuddyRunner(record, current, {
    platform,
    stableHostRoot: deps.stableHostRoot ?? STABLE_HOST_ROOT,
    sourceRunner: deps.runner ?? RUNNER,
    pidFile,
    allowCrossDirectoryRunner: true,
  }) ? { record, current, text } : null;
}

export function ownsRunner(runtime, record, platform) {
  if (typeof record?.runner !== 'string') return false;
  const expected = path.join(runtime.activeRoot, runtime.entrypoint);
  if (platform === 'win32') {
    return path.win32.normalize(record.runner).toLowerCase() === path.win32.normalize(expected).toLowerCase();
  }
  return record.runner === expected;
}

// WScript and the shell can both return successfully before Node even loads.
// Require the same fresh watchdog on consecutive probes, independent of CDP.
export async function waitForWorkBuddyGuardian(runtime, deps, startedAt, previous) {
  const deadline = performance.now() + (deps.guardianTimeoutMs ?? 10_000);
  let last;
  do {
    const guardian = readWorkBuddyGuardian(deps, true);
    const current = guardian?.current;
    const fresh = current && Number.isFinite(guardian.record.startedAtMs) && guardian.record.startedAtMs >= startedAt &&
      (!previous || current.pid !== previous.pid || current.createdAtMs !== previous.createdAtMs);
    if (fresh && ownsRunner(runtime, guardian.record, deps.platform)) {
      if (last?.pid === current.pid && last.createdAtMs === current.createdAtMs) return;
      last = current;
    } else {
      last = null;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(deps.guardianPollMs ?? 250, remaining));
  } while (performance.now() < deadline);
  throw new Error('未能确认 WorkBuddy 守护进程启动，请检查守护日志。');
}

export async function stopFailedGuardian(runtime, deps, startedAt) {
  const text = readPidRecordText(deps.pidFile, deps.fs);
  if (text === null) return;
  const record = parseOwnerRecord(text);
  if (!ownsRunner(runtime, record, deps.platform) || !Number.isFinite(record.startedAtMs) || record.startedAtMs < startedAt) {
    throw new Error('守护记录不属于本次启动，已保留并跳过重启。');
  }
  // Narrow recovery to this exact registration. Never sweep other installations.
  await deps.stopManagedDaemon({ ...deps, findPids: () => [], expectedOwnerText: text });
}

function readOwnerBeforeStop(pidFile, deps) {
  const text = readPidRecordText(pidFile, deps.fs);
  if (deps.expectedOwnerText !== undefined && text !== null && text !== deps.expectedOwnerText) {
    throw new Error('WorkBuddy 守护 PID 记录已变更，已保留新记录并中止。');
  }
  return text;
}

export function stopManagedDaemon(deps = {}) {
  const platform = deps.platform ?? PLAT;
  const pidFile = deps.pidFile ?? PID_FILE;
  const fsApi = deps.fs ?? fs;
  const runnerPath = deps.runner ?? RUNNER;
  const stableHostRoot = deps.stableHostRoot ?? STABLE_HOST_ROOT;
  if (platform === 'win32') {
    const spawnSyncFn = deps.spawnSync ?? spawnSync;
    const queryPids = deps.findPids ?? (() => findWindowsRunnerPids(false, {
      platform,
      runner: runnerPath,
      stableHostRoot,
      spawnSync: spawnSyncFn,
    }));
    const inspectPid = deps.inspectWindowsProcess ?? ((pid) => inspectWindowsProcess(pid, { spawnSync: spawnSyncFn }));
    const beforePid = readOwnerBeforeStop(pidFile, deps);
    const owner = parseOwnerRecord(beforePid);
    const recorded = isWindowsRunnerRecord(owner, pidFile) ? owner : null;
    if (beforePid !== null && !recorded) {
      throw new Error('无法核实 WorkBuddy 守护 PID 记录，已保留并中止。');
    }
    const crossDirContext = {
      platform: 'win32',
      stableHostRoot,
      sourceRunner: runnerPath,
      pidFile,
      allowCrossDirectoryRunner: true,
    };
    const queryAllManaged = () => {
      const pids = new Set(queryPids());
      if (!recorded) return [...pids];
      const pid = Number(recorded.pid);
      const inspected = inspectPid(pid);
      if (inspected?.found === false && inspected.process === null) {
        pids.delete(pid);
        return [...pids];
      }
      requireProcessIdentity(inspected?.process, pid);
      if (isManagedWorkBuddyRunner(recorded, inspected.process, crossDirContext)) pids.add(pid);
      else pids.delete(pid);
      return [...pids];
    };
    const managed = queryAllManaged();
    let remaining = new Set(managed);
    for (const pid of managed) {
      if (!remaining.has(pid)) continue;
      const kill = spawnSyncFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 8_000,
      });
      if (!kill || kill.error || kill.signal || (kill.status !== 0 && kill.status !== 128)) {
        throw new Error(`无法停止 WorkBuddy 守护进程 ${pid}（${spawnFailureDetail(kill)}）。`);
      }
      remaining = new Set(queryAllManaged());
      if (kill.status === 128 && remaining.has(pid)) {
        throw new Error(`无法停止 WorkBuddy 守护进程 ${pid}（${spawnFailureDetail(kill)}）。`);
      }
      if (remaining.size === 0) break;
    }
    if (remaining.size > 0) {
      throw new Error(`WorkBuddy 守护进程仍在运行（PID ${[...remaining].join(', ')}）。`);
    }
    const currentPid = readPidRecordText(pidFile, fsApi);
    if (currentPid === null) return;
    if (currentPid !== beforePid) {
      throw new Error('WorkBuddy 守护 PID 记录已变更；已保留新记录并中止。');
    }
    try {
      fsApi.unlinkSync(pidFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return;
  }
  if (platform === 'linux') {
    const beforePid = readOwnerBeforeStop(pidFile, deps);
    if (beforePid === null) return;
    const owner = parseOwnerRecord(beforePid);
    const pid = Number(owner?.pid);
    const timestamp = Number(owner?.createdAtMs) || Number(owner?.startedAtMs);
    if (!owner || !Number.isSafeInteger(pid) || pid < 1 || !Number.isFinite(timestamp) || timestamp <= 0 ||
        typeof owner.image !== 'string' || !path.posix.isAbsolute(owner.image) ||
        typeof owner.runner !== 'string' || !path.posix.isAbsolute(owner.runner) ||
        !owner.runner.endsWith('/scripts/wb-cdp-runner.mjs') || owner.runner.split('/').includes('..') ||
        typeof owner.pidFile !== 'string' || path.posix.normalize(owner.pidFile) !== path.posix.normalize(pidFile)) {
      throw new Error('无法核实 WorkBuddy 守护 PID 记录，已保留并中止。');
    }
    const readProcess = deps.readGuardianProcess ?? (pid => readLinuxProcess(pid, { strict: true }));
    const killFn = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
    const waitMs = deps.stopTimeoutMs ?? 5_000;
    const pollMs = deps.pollIntervalMs ?? 100;
    const linuxContext = {
      platform: 'linux',
      stableHostRoot,
      sourceRunner: runnerPath,
      pidFile,
      allowCrossDirectoryRunner: true,
    };
    const readManaged = () => {
      const proc = readProcess(pid);
      if (proc === null) return null;
      if (Number.isInteger(pid) && pid >= 1 && proc.pid === pid && (proc.state === 'Z' || proc.state === 'X')) {
        return null;
      }
      requireProcessIdentity(proc, pid);
      return isManagedWorkBuddyRunner(owner, proc, linuxContext) ? proc : null;
    };
    const managed = readManaged();
    if (managed) {
      try {
        killFn(managed.pid, 'SIGTERM');
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          throw new Error(`无法停止 WorkBuddy 守护进程 ${managed.pid}（${error?.code || 'kill error'}）。`);
        }
      }
      const deadline = Date.now() + waitMs;
      while (readManaged() && Date.now() < deadline) {
        if (pollMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(pollMs, Math.max(1, deadline - Date.now())));
        }
      }
      if (readManaged()) {
        throw new Error(`WorkBuddy 守护进程仍在运行（PID ${managed.pid}）。`);
      }
    }
    const currentPid = readPidRecordText(pidFile, fsApi);
    if (currentPid === null) return;
    if (currentPid !== beforePid) {
      throw new Error('WorkBuddy 守护 PID 记录已变更；已保留新记录并中止。');
    }
    try {
      fsApi.unlinkSync(pidFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return;
  }
  try {
    if (!fsApi.existsSync(pidFile)) return;
    const pid = parseInt(fsApi.readFileSync(pidFile, 'utf8').trim(), 10);
    if (!Number.isFinite(pid) || pid <= 0) return;
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  } finally {
    fsApi.rmSync(pidFile, { force: true });
  }
}

export function startDaemon(runtime, deps = {}) {
  const platform = deps.platform ?? PLAT;
  const fsApi = deps.fs ?? fs;
  const spawnFn = deps.spawn ?? spawn;
  const port = String(process.env[ENV_KEY] || '9335');
  const pidFile = deps.pidFile ?? PID_FILE;
  const logFn = deps.log ?? console.log;
  const stopFn = deps.stopManagedDaemon ?? (() => stopManagedDaemon(deps));
  if (!deps.skipStop) stopFn();
  if (platform === 'linux' && runtime) {
    const launchFn = deps.startDetachedLauncher ?? startDetachedLauncher;
    const pid = launchFn(runtime.launcher, ['--watchdog'], { env: { ...(deps.env ?? process.env), [ENV_KEY]: deps.port ?? port } });
    if (!Number.isInteger(pid) || pid < 1) throw new Error('WorkBuddy 守护启动器未能启动。');
    logFn(`  ✓ 守护启动器已调用（pid ${pid}，日志 ${path.join(beautiCodeLocalRoot(deps.env ?? process.env, home), 'logs', 'wb-runner.log')}）`);
    return;
  }
  if (platform === 'win32' && runtime) {
    const launchWinFn = deps.startWindowsStartupVbs ?? startWindowsStartupVbs;
    const launched = launchWinFn(deps.startupVbs ?? STARTUP_VBS);
    if (!launched?.ok) throw new Error('WorkBuddy 守护启动器未能启动。');
    logFn(`  ✓ 守护启动器已调用（${launched.pid ? `pid ${launched.pid}，` : ''}日志 ${deps.logFile ?? WIN_LOG}）`);
    return;
  }
  const logFile = deps.logFile ?? (platform === 'darwin' ? MAC_LOG : platform === 'win32' ? WIN_LOG : '/tmp/beauticode-wb-runner.log');
  fsApi.mkdirSync(path.dirname(logFile), { recursive: true });
  fsApi.mkdirSync(path.dirname(pidFile), { recursive: true });
  const out = fsApi.openSync(logFile, 'a');
  let child;
  try {
    child = spawnFn(deps.node ?? process.execPath, [deps.runner ?? RUNNER, '--watchdog'], {
      detached: true, stdio: ['ignore', out, out],
      env: { ...(deps.env ?? process.env), [ENV_KEY]: deps.port ?? port },
      windowsHide: true,
    });
  } finally {
    if (out !== null) fsApi.closeSync(out);
  }
  if (!Number.isInteger(child.pid) || child.pid < 1) {
    child.once?.('error', () => {}); // spawn also reports failure on the next tick
    throw new Error('WorkBuddy 守护启动器未能启动。');
  }
  child.unref();
  if (platform !== 'win32') fsApi.writeFileSync(pidFile, String(child.pid));
  logFn(`  ✓ 守护启动器已调用（pid ${child.pid}，日志 ${logFile}）`);
}
