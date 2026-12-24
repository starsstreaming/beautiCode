#!/usr/bin/env node
/**
 * wb-setup.mjs — beautiCode × WorkBuddy 一键安装/卸载/状态（Windows / macOS / Linux 通用）
 *
 * 做两件事，做完之后「点 WorkBuddy 图标」就有自定义背景：
 *   A. 持久化环境变量 WORKBUDDY_REMOTE_DEBUGGING_PORT —— WorkBuddy 主进程在启动时读它
 *      开 CDP（app.asar/main/index.js 的 applyCliCommandLineSwitches），所以点图标启动也带 CDP
 *   B. 安装登录自启的注入守护（wb-cdp-runner.mjs，内部 3s 重连）—— WorkBuddy 一运行就注入
 *      完整序列（UI + 契约 CSS + token 覆盖 + 硬编码中立化 + 样式看门狗）
 *
 * 用法：
 *   node wb-setup.mjs              # 安装（默认）
 *   node wb-setup.mjs install
 *   node wb-setup.mjs status       # 查看安装与连接状态
 *   node wb-setup.mjs uninstall    # 拆除（守护 + 自启 + 环境变量）
 *   node wb-setup.mjs --port 9335
 *
 * 平台做法：
 *   macOS  ：LaunchAgent（RunAtLoad+KeepAlive，登录时 launchctl setenv + 常驻 runner）
 *   Windows：setx 持久化用户 env + 「启动」文件夹放隐藏运行的 VBS
 *   Linux  ：environment.d（systemd 用户会话 env）+ ~/.config/autostart/*.desktop
 *            （autostart 执行稳定 runtime 的 launcher.sh；守护会在 10 秒窗口内带 env 修复性重启无 CDP 的新进程）
 *
 * 安全：不写 ~/.workbuddy/；卸载可完整还原。
 */

import { spawn, spawnSync, execSync } from 'node:child_process';
import { inspectWindowsProcess, isManagedWorkBuddyRunner, readGuardianProcess, readLinuxProcess } from './guardian-process.mjs';
import fs from 'node:fs';
import { workbuddyWindowsPaths, workbuddyWindowsWiring } from './workbuddy-windows-wiring.mjs';
import { commitWorkbuddyInstall } from './workbuddy-install-transaction.mjs';
import { workbuddyLinuxPaths, workbuddyLinuxWiring } from './workbuddy-linux-wiring.mjs';

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  activateStableRuntime,
  beautiCodeLocalRoot,
  discardStableRuntime,
  hostRuntimeRoot,
  renderRuntimeLauncherPs1,
  renderRuntimeLauncherSh,
  renderXdgDesktopEntry,
  resolveNodeExecutable,
  stableRuntimeRoot,
  startDetachedLauncher,
  startWindowsStartupVbs,
  startupDirectory,
  syncStableRuntime,
} from './portable-runtime.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(REPO, 'scripts', 'wb-cdp-runner.mjs');
const NODE = process.execPath;
const PLAT = process.platform; // darwin | win32 | linux
const ENV_KEY = 'WORKBUDDY_REMOTE_DEBUGGING_PORT';
const PACKAGED_RUNTIME = process.env.BEAUTICODE_PACKAGED_RUNTIME === '1';
const xdgConfigHome = process.env.XDG_CONFIG_HOME;
const DATA_ROOT = PLAT === 'win32'
  ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  : PLAT === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : (xdgConfigHome && path.isAbsolute(xdgConfigHome)
      ? xdgConfigHome
      : path.join(os.homedir(), '.config'));
const DATA_DIR = path.join(DATA_ROOT, 'beauticode');
const PORT_FILE = path.join(DATA_DIR, 'workbuddy-port.json');
const PORT_CANDIDATES = [9336, 9335, 9222, 9223, 9229, 9230, 9300, 9310, 9320, 9340, 9350];

// ── 参数 ──────────────────────────────────────────────────────────────
let cmd = 'install';
let port = String(process.env[ENV_KEY] || '9335');

const log = (...m) => console.log(...m);
const run = (cmdline, opts = {}) => {
  try { return { ok: true, out: execSync(cmdline, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }) }; }
  catch (e) { return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') + e.message }; }
};
const home = os.homedir();

function readConfiguredPort() {
  try {
    const value = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8')).port;
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  } catch { return null; }
}

function writeConfiguredPort(value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PORT_FILE, JSON.stringify({ port: Number(value), updatedAt: new Date().toISOString() }) + '\n', {
    encoding: 'utf8', mode: 0o600,
  });
}

function isLoopbackPortFree(value) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(value, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function hasWorkBuddyCdp(value) {
  try {
    const response = await fetch(`http://127.0.0.1:${value}/json/list`, {
      signal: AbortSignal.timeout(350), redirect: 'error',
    });
    if (!response.ok) return false;
    const targets = await response.json();
    return Array.isArray(targets) && targets.some((target) => {
      if (target?.type !== 'page' || typeof target.url !== 'string') return false;
      try {
        // Keep the setup probe usable before dist is built. The adapter contract
        // matches the file: renderer suffix, not the platform's Resources casing.
        const url = new URL(target.url);
        return url.protocol === 'file:' && decodeURIComponent(url.pathname).endsWith('/app.asar/renderer/index.html');
      } catch { return false; }
    });
  } catch { return false; }
}

async function chooseInstallPort() {
  const configured = readConfiguredPort();
  const requested = Number(port);
  const ordered = [
    ...(configured ? [configured] : []),
    ...(Number.isInteger(requested) ? [requested] : []),
    ...PORT_CANDIDATES,
  ].filter((value, index, all) => Number.isInteger(value) && value > 0 && value <= 65535 && all.indexOf(value) === index);
  // A WorkBuddy that is already serving CDP wins over a merely free port, so a
  // stale configured port never shadows the live instance (false "no CDP" warning).
  for (const candidate of ordered) {
    if (await hasWorkBuddyCdp(candidate)) return String(candidate);
  }
  for (const candidate of ordered) {
    if (await isLoopbackPortFree(candidate)) return String(candidate);
  }
  throw new Error('没有可用的 WorkBuddy loopback CDP 端口。');
}

function broadcastWindowsEnvironment() {
  if (PLAT !== 'win32') return;
  const ps = [
    'Add-Type -Namespace Beauticode -Name NativeMethods -MemberDefinition',
    '"[DllImport(\\"user32.dll\\", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);"',
    '; $result=[UIntPtr]::Zero; [Beauticode.NativeMethods]::SendMessageTimeout([IntPtr]0xffff,0x1a,[UIntPtr]::Zero,"Environment",2,1000,[ref]$result) | Out-Null',
  ].join(' ');
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
    stdio: 'ignore', windowsHide: true,
  });
}

const WB_RUNTIME_PREFIXES = [
  'scripts/wb-cdp-runner.mjs',
  'scripts/guardian-process.mjs',
  'scripts/quick-launch.mjs',
  'scripts/wb-startup-media.mjs',
  'scripts/wb-runner-log.mjs',
  'scripts/wb-theme-name-diagnostic.mjs',
  'packages/core/dist/',
  'packages/adapter-workbuddy/dist/',
  'assets/themes/internal-beyond/',
];
function wbRuntimeFilter(relative, entry) {
  const normalized = relative.replaceAll('\\', '/');
  return entry.isDirectory()
    ? WB_RUNTIME_PREFIXES.some((prefix) => prefix.startsWith(normalized) || normalized.startsWith(prefix))
    : WB_RUNTIME_PREFIXES.some((prefix) => prefix.endsWith('/') ? normalized.startsWith(prefix) : normalized === prefix);
}

async function prepareStableRuntime() {
  const runtime = await syncStableRuntime({
    sourceRoot: REPO,
    stableRoot: STABLE_ROOT,
    host: 'workbuddy',
    entrypoint: 'scripts/wb-cdp-runner.mjs',
    filter: wbRuntimeFilter,
    activate: false,
  });
  try {
    runtime.node = await resolveNodeExecutable({ stableRoot: runtime.hostRoot });
    return runtime;
  } catch (error) {
    await discardStableRuntime(runtime);
    throw error;
  }
}

// ── 各平台路径与实现 ──────────────────────────────────────────────────
const LAUNCHER_MAC = path.join(home, 'Library/LaunchAgents/com.beauticode.wb-runner.plist');
const MAC_LOG = path.join(home, 'Library/Logs/beauticode-wb-runner.log');
const STABLE_ROOT = stableRuntimeRoot(process.env, home);
const STABLE_HOST_ROOT = hostRuntimeRoot(STABLE_ROOT, 'workbuddy');
const STARTUP_VBS = workbuddyWindowsPaths(process.env, home).startup;
const WIN_LOG = path.join(
  process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
  'beauticode', 'logs', 'wb-runner.log',
);
const linuxPaths = workbuddyLinuxPaths(process.env, home);
const LINUX_ENV = linuxPaths.environment;
const LINUX_DESKTOP = linuxPaths.desktop;
const LINUX_LOG = path.join(beautiCodeLocalRoot(process.env, home), 'logs', 'wb-launcher.log');
// Linux uses the owner record that wb-cdp-runner --watchdog writes itself.
const PID_FILE = PLAT === 'win32'
  ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'beauticode', 'wb-runner.pid')
  : PLAT === 'darwin'
    ? path.join(home, 'Library', 'Logs', 'beauticode-wb-runner.pid')
    : path.join(DATA_DIR, 'wb-runner.pid');

const macPlist = () => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.beauticode.wb-runner</string>
  <key>ProgramArguments</key><array>
    <string>/bin/sh</string><string>-c</string>
    <string>launchctl setenv ${ENV_KEY} ${port} 2>/dev/null; exec ${JSON.stringify(NODE)} ${JSON.stringify(RUNNER)} --watchdog</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${MAC_LOG}</string>
  <key>StandardErrorPath</key><string>${MAC_LOG}</string>
</dict></plist>`;


function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
const linuxDesktop = () => {
  const cmd = `exec ${shSingleQuote(NODE)} ${shSingleQuote(RUNNER)} --watchdog >> /tmp/beauticode-wb-runner.log 2>&1`;
  const escaped = cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `[Desktop Entry]
Type=Application
Name=beautiCode WorkBuddy runner
Comment=注入 WorkBuddy 自定义背景（CDP）
Exec=/bin/sh -c "${escaped}"
X-GNOME-Autostart-enabled=true
Terminal=false`;
};

function installMac() {
  fs.mkdirSync(path.dirname(LAUNCHER_MAC), { recursive: true });
  fs.mkdirSync(path.dirname(MAC_LOG), { recursive: true });
  fs.writeFileSync(LAUNCHER_MAC, macPlist());
  run(`launchctl unload "${LAUNCHER_MAC}" 2>/dev/null`); // 覆盖安装
  const load = run(`launchctl load "${LAUNCHER_MAC}"`);
  if (!load.ok) throw new Error('launchctl load 失败，请检查 WorkBuddy LaunchAgent 的装载状态。');
  log('  ✓ LaunchAgent 已装载（登录自启 + KeepAlive）');
  // 会话内立即生效（跨重启由 plist 的 RunAtLoad 补）
  const setenv = run(`launchctl setenv ${ENV_KEY} ${port}`);
  if (!setenv.ok) throw new Error('launchctl setenv 失败，LaunchAgent 已装载，请核实当前会话的端口设置。');
  log(`  ✓ launchctl setenv —— 之后点图标启动的 WorkBuddy 自带 CDP`);
}
function uninstallMac() {
  const invoke = (...args) => {
    const result = spawnSync('launchctl', args, { encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new Error(`launchctl ${args[0]} 失败；保留 LaunchAgent 配置以便重试。`);
    return result.stdout || '';
  };
  // A failed unsetenv is retryable after unload; do not try unloading an
  // already-absent job. An unreadable job list is not proof of absence.
  const loaded = invoke('list').split(/\r?\n/).some(line =>
    line.trim().split(/\s+/).at(-1) === 'com.beauticode.wb-runner');
  if (loaded) invoke('unload', LAUNCHER_MAC);
  invoke('unsetenv', ENV_KEY);
  fs.rmSync(LAUNCHER_MAC, { force: true });
  log('  ✓ 已拆除 LaunchAgent 并 unsetenv');
}
function statusMac() {
  const listed = run(`launchctl list 2>/dev/null`).out;
  const loaded = listed.split('\n').some((l) => l.includes('com.beauticode.wb-runner'));
  log(`  LaunchAgent：${fs.existsSync(LAUNCHER_MAC) ? '已安装' : '未安装'}${loaded ? '（已装载）' : ''}`);
}

async function installWin(runtime) {
  const transaction = workbuddyWindowsWiring({env:process.env,home,launcher:runtime.launcher,journal:path.join(DATA_DIR,'workbuddy-env-ownership.json')}).install(port);
  log('  ✓ 用户端口配置已备份、写入并回读验证');

  /* Startup ownership and reversible file writes are handled by the wiring transaction. */
  return transaction;
}
function uninstallWin() {
  const restored = workbuddyWindowsWiring({env:process.env,home,launcher:path.join(STABLE_HOST_ROOT,'launcher.ps1'),journal:path.join(DATA_DIR,'workbuddy-env-ownership.json')}).remove();
  broadcastWindowsEnvironment();
  log(restored === 'restored' ? '  ✓ 已拆除启动项并恢复原用户环境变量' : '  ✓ 已拆除启动项；未受本次安装管理或后来修改的环境变量已保留');
}
function statusWin() {
  log(`  用户 env：${run('reg query "HKCU\\Environment" /v ' + ENV_KEY).out.includes(ENV_KEY) ? '已设置' : '未设置'}`);
  log(`  启动项：${fs.existsSync(STARTUP_VBS) ? '已安装' : '未安装'}`);
  let state = '不存在';
  try {
    const info = fs.statSync(WIN_LOG);
    const writable = (() => { try { fs.accessSync(WIN_LOG, fs.constants.W_OK); return true; } catch { return false; } })();
    state = `${writable ? '可写' : '不可写'}，最后更新 ${info.mtime.toISOString()}`;
  } catch { /* read-only status: missing is not proof the runner stopped */ }
  log(`  守护日志：${state}`);
}

function installLinux(runtime) {
  if (!runtime) throw new Error('Stable WorkBuddy runtime required.');
  const transaction = workbuddyLinuxWiring({ env: process.env, home, launcher: runtime.launcher }).install(port);
  log('  ✓ environment.d + autostart 已写入（下次登录生效；当前会话可手动 export）');
  return transaction;
}
function uninstallLinux() {
  workbuddyLinuxWiring({ env: process.env, home, launcher: path.join(STABLE_HOST_ROOT, 'launcher.sh') }).remove();
  log('  ✓ 已拆除 environment.d 与 autostart');
}
function statusLinux() {
  log(`  environment.d：${fs.existsSync(LINUX_ENV) ? '已安装' : '未安装'}`);
  log(`  autostart：${fs.existsSync(LINUX_DESKTOP) ? '已安装' : '未安装'}`);
}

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

function managedWindowsRunnerProcess(deps = {}) {
  const platform = deps.platform ?? PLAT;
  if (platform !== 'win32' && platform !== 'linux') return null;
  const pidFile = deps.pidFile ?? PID_FILE;
  const fsApi = deps.fs ?? fs;
  const readProcess = deps.readGuardianProcess ?? readGuardianProcess;
  let record;
  try { record = JSON.parse(fsApi.readFileSync(pidFile, 'utf8')); }
  catch { return null; }
  const pid = Number(record?.pid);
  const current = readProcess(pid);
  return isManagedWorkBuddyRunner(record, current, {
    platform,
    stableHostRoot: deps.stableHostRoot ?? STABLE_HOST_ROOT,
    sourceRunner: deps.runner ?? RUNNER,
    pidFile,
    allowCrossDirectoryRunner: true,
  }) ? current : null;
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
    const beforePid = readPidRecordText(pidFile, fsApi);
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
      if (!kill || kill.error || kill.signal || kill.status !== 0) {
        throw new Error(`无法停止 WorkBuddy 守护进程 ${pid}（${spawnFailureDetail(kill)}）。`);
      }
      remaining = new Set(queryAllManaged());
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
    const beforePid = readPidRecordText(pidFile, fsApi);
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
  const pidFile = deps.pidFile ?? PID_FILE;
  const logFn = deps.log ?? log;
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
    child = spawnFn(deps.node ?? NODE, [deps.runner ?? RUNNER, '--watchdog'], {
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

export async function installWorkBuddy(options = {}) {
  const platform = options.platform ?? PLAT;
  const runtime = options.runtime;
  const stopFn = options.stopManagedDaemon ?? (() => stopManagedDaemon(options));
  const startFn = options.startDaemon ?? ((rt) => startDaemon(rt, { ...options, skipStop: true }));
  const broadcastFn = options.broadcastEnvironment ?? (() => {
    if (platform === 'win32') broadcastWindowsEnvironment();
  });
  if (runtime) {
    try {
      await commitWorkbuddyInstall({
        runtime,
        expectedLauncher: options.expectedLauncher,
        portFile: options.portFile ?? PORT_FILE,
        portText: options.portText,
        install: options.install,
        activate: options.activate,
        // Stop the previous guardian inside the transaction so a failed or
        // unverified shutdown rolls back wiring, port config and runtime pointer.
        afterActivate: async () => {
          await stopFn();
          await startFn(runtime);
        },
        discard: options.discard,
      });
    } catch (error) {
      if (platform === 'win32') broadcastFn();
      throw error;
    }
    if (platform === 'win32') broadcastFn();
    return;
  }
  if (options.installFallback) await options.installFallback();
  await stopFn();
  await startFn(null);
}

export function uninstallManagedWorkBuddy(deps = {}) {
  const platform = deps.platform ?? PLAT;
  const stopFn = deps.stopManagedDaemon ?? (() => stopManagedDaemon(deps));
  const teardown = deps.teardown ?? (() => {
    if (platform === 'darwin') uninstallMac();
    else if (platform === 'win32') uninstallWin();
    else uninstallLinux();
  });
  stopFn();
  teardown();
}

async function cdpUp() {
  return hasWorkBuddyCdp(Number(port));
}

// ── 命令 ──────────────────────────────────────────────────────────────
async function reportStatus() {
  if ((PLAT === 'win32' || PLAT === 'linux') && process.argv.includes('--machine-status')) {
    let health = { state: 'probe-failed' };
    try {
      const adapterUrl = pathToFileURL(path.join(REPO, 'packages', 'adapter-workbuddy', 'dist', 'index.js')).href;
      const adapter = await import(adapterUrl);
      health = await adapter.inspectWorkBuddyUiHealth(Number(port));
    } catch { /* report a sanitized failure instead of spawning the long-lived runner */ }
    process.stdout.write(JSON.stringify({
      installed: fs.existsSync(PLAT === 'linux' ? LINUX_DESKTOP : STARTUP_VBS),
      running: Boolean(managedWindowsRunnerProcess()),
      health,
    }) + '\n');
    return;
  }
  log(`平台：${PLAT}   端口：${port}`);
  if (PLAT === 'darwin') statusMac(); else if (PLAT === 'win32') statusWin(); else statusLinux();
  log(`  CDP：${(await cdpUp()) ? '在线（WorkBuddy 正带着调试端口运行）' : '离线（WorkBuddy 未启动，或本次启动还没带 CDP）'}`);
  log('  提示：CDP 离线时点一次 WorkBuddy 图标，守护会在 3 秒内自动连上注入。');
}

async function runCli() {
  const argv = process.argv.slice(2);
  cmd = 'install';
  port = String(process.env[ENV_KEY] || '9335');
  let portExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'install' || a === 'uninstall' || a === 'status') cmd = a;
    else if (a === '--port' || a === '-p') { port = argv[++i] ?? ''; portExplicit = true; }
    else if (a === '--help' || a === '-h') cmd = 'help';
  }
  if (cmd === 'help') {
    console.log([
      '用法：node wb-setup.mjs [install|uninstall|status] [--port 9335]',
      '',
      'install   安装环境变量 + 登录自启守护，并立即启动守护（默认）',
      'status    查看安装与 CDP 连接状态',
      'uninstall 拆除守护、自启项与环境变量',
    ].join('\n'));
    process.exit(0);
  }
  if (cmd !== 'install' && !portExplicit) {
    const configured = readConfiguredPort();
    if (configured) port = String(configured);
  }
  if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) {
    console.error(`端口无效：${port}`); process.exit(2);
  }
  if (cmd === 'install' && !portExplicit) {
    port = await chooseInstallPort();
  }
  if (!fs.existsSync(RUNNER)) {
    console.error(`找不到 ${RUNNER} —— 请在 beautiCode 仓库里运行本脚本`); process.exit(2);
  }

  if (cmd === 'status') {
    await reportStatus();
  } else if (cmd === 'uninstall') {
    log('拆除 beautiCode × WorkBuddy：');
    uninstallManagedWorkBuddy();
    log('完成。已停止受管理的守护并拆除自启项。');
  } else {
    if (PACKAGED_RUNTIME) {
      log('  ✓ 使用包内预构建 WorkBuddy adapter');
    } else if (!fs.existsSync(path.join(REPO, 'package-lock.json'))) {
      throw new Error('包内 WorkBuddy runtime 不完整：缺少预构建 adapter；拒绝访问源码或临时 npm 缓存。');
    } else {
      const build = spawnSync('npm', ['run', 'build', '-w', '@beauticode/adapter-workbuddy'], {
        cwd: REPO, encoding: 'utf8', shell: PLAT === 'win32',
      });
      if (build.status !== 0) {
        throw new Error(`adapter 编译失败：\n${(build.stderr || build.stdout || '').slice(0, 400)}`);
      }
      log('  ✓ adapter 编译通过');
    }

    // install — resolve and stage first; startup wiring is only replaced after
    // the stable runtime and verified Node are ready.
    log(`安装 beautiCode × WorkBuddy（${PLAT}，端口 ${port}）：`);
    const stableRuntime = PLAT === 'win32' || PLAT === 'linux' ? await prepareStableRuntime() : null;
    await installWorkBuddy({
      platform: PLAT,
      runtime: stableRuntime,
      expectedLauncher: stableRuntime
        ? () => (PLAT === 'linux'
          ? renderRuntimeLauncherSh({ host: 'workbuddy', startupLogPath: LINUX_LOG, nodePath: stableRuntime.node.path })
          : renderRuntimeLauncherPs1({ host: 'workbuddy', startupLogPath: WIN_LOG }))
        : undefined,
      portFile: PORT_FILE,
      portText: JSON.stringify({ port: Number(port) }, null, 2) + '\n',
      install: () => (PLAT === 'win32' ? installWin(stableRuntime) : installLinux(stableRuntime)),
      activate: () => activateStableRuntime(stableRuntime, {
        nodePath: stableRuntime.node.path,
        startupLogPath: PLAT === 'linux' ? LINUX_LOG : WIN_LOG,
      }),
      discard: () => discardStableRuntime(stableRuntime),
      installFallback: () => { writeConfiguredPort(port); installMac(); },
    });

    // A launcher PID alone does not prove that the watchdog registered.
    if (stableRuntime) {
      const deadline = Date.now() + 10_000;
      while (!managedWindowsRunnerProcess()) {
        if (Date.now() >= deadline) {
          throw new Error('安装配置已写入，但无法确认新守护已启动。请检查 status 和守护日志。');
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    const up = await cdpUp();
    if (up) {
      log('  ✓ WorkBuddy CDP 在线 —— 注入应已完成，侧栏找「自定义背景」');
    } else {
      log('  ⚠ WorkBuddy 当前没带 CDP（还没重启过）。点一次 WorkBuddy 图标重启它，');
      log('    守护会在 3 秒内自动连上注入 —— 之后每次点图标都直接生效。');
    }
    log('完成。卸载：node wb-setup.mjs uninstall');
  }
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const invokedPath = path.resolve(process.argv[1]);
  const same = (a, b) => (PLAT === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(invokedPath, selfPath)) return true;
  try {
    return same(fs.realpathSync(invokedPath), fs.realpathSync(selfPath));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  await runCli();
}
