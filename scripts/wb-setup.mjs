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

import { spawnSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import {
  DATA_DIR, ENV_KEY, MAC_LOG, RUNNER, STABLE_HOST_ROOT, STABLE_ROOT, STARTUP_VBS, WIN_LOG,
  readWorkBuddyGuardian, startDaemon, stopManagedDaemon,
} from './workbuddy-guardian.mjs';
export { findWindowsRunnerPids, startDaemon, stopManagedDaemon } from './workbuddy-guardian.mjs';
import { workbuddyWindowsWiring } from './workbuddy-windows-wiring.mjs';
import { commitWorkbuddyInstall, parseWorkBuddyPort } from './workbuddy-install-transaction.mjs';
import { workbuddyLinuxPaths, workbuddyLinuxWiring } from './workbuddy-linux-wiring.mjs';
import { resolveRegisteredExecutable } from '../packages/beauticode-desktop/src/windows-host-install.mjs';

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  activateStableRuntime,
  beautiCodeLocalRoot,
  discardStableRuntime,
  renderRuntimeLauncherPs1,
  renderRuntimeLauncherSh,
  resolveNodeExecutable,
  syncStableRuntime,
} from './portable-runtime.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const PLAT = process.platform; // darwin | win32 | linux
const PACKAGED_RUNTIME = process.env.BEAUTICODE_PACKAGED_RUNTIME === '1';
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
    return parseWorkBuddyPort(fs.readFileSync(PORT_FILE, 'utf8'));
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
  'scripts/wb-connection.mjs', 'scripts/wb-gallery.mjs', 'scripts/wb-presentation.mjs', 'scripts/wb-switch-receipt.mjs', 'scripts/wb-startup-media.mjs',
  'scripts/wb-runner-log.mjs',
  'scripts/wb-theme-name-diagnostic.mjs',
  'packages/beauticode-desktop/src/windows-host-install.mjs',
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
const linuxPaths = workbuddyLinuxPaths(process.env, home);
const LINUX_ENV = linuxPaths.environment;
const LINUX_DESKTOP = linuxPaths.desktop;
const LINUX_LOG = path.join(beautiCodeLocalRoot(process.env, home), 'logs', 'wb-launcher.log');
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

export async function installWorkBuddy(options = {}) {
  const platform = options.platform ?? PLAT;
  const runtime = options.runtime;
  const stopFn = options.stopManagedDaemon ?? stopManagedDaemon;
  const startFn = options.startDaemon ?? ((rt, selectedPort) => startDaemon(rt, { ...options, port: selectedPort ?? options.port ?? port, skipStop: true }));
  const broadcastFn = options.broadcastEnvironment ?? (() => {
    if (platform === 'win32') broadcastWindowsEnvironment();
  });
  if (runtime) {
    try {
      await commitWorkbuddyInstall({
        ...options,
        platform,
        log: options.log ?? log,
        portFile: options.portFile ?? PORT_FILE,
        port: options.port ?? port,
        startupVbs: options.startupVbs ?? STARTUP_VBS,
        stopManagedDaemon: stopFn,
        startDaemon: startFn,
      });
    } finally {
      if (platform === 'win32') broadcastFn();
    }
    return;
  }
  if (options.installFallback) await options.installFallback();
  await stopFn(options);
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
      running: Boolean(readWorkBuddyGuardian()),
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
      executableRecord: PLAT === 'win32' ? {
        file: path.join(beautiCodeLocalRoot(), 'hosts', 'workbuddy', 'executable.json'),
        resolve: () => resolveRegisteredExecutable('workbuddy'),
      } : undefined,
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
