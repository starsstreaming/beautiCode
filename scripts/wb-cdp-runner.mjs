#!/usr/bin/env node
/**
 * wb-cdp-runner.mjs — WorkBuddy 背景功能注入守护（完整版）
 *
 * 应用序列（对齐 docs/host-adapter-workbuddy.md 的 M1 / §5.2 / §5.7）：
 *   1) UI payload：侧栏「自定义背景」条目 + 背景面板 + #beauticode-bg-stage
 *   2) 契约 CSS：buildContractCss（壁纸区透明 / 浮层统一 α=0.82 / 压平 / 遮罩；
 *      浅深两套同时烘，切主题不需重注）
 *   3) token 覆盖层：页面侧 TOKEN_SCAN_EXPRESSION 扫描 → buildTokenOverlayCss
 *   4) 硬编码中性面中立化：HARDCODED_SURFACE_SCAN_EXPRESSION → buildHardcodedSurfaceCss
 *   5) 样式看门狗：buildStyleKeeperExpression 把我们的 <style> 钉在 <head> 末尾
 *
 * 没有第 2-5 步时，壁纸被 .teams-container（100% 不透明外壳）整个盖住 ——
 * 「导入了图片但看不到」就是这个原因。
 *
 * 用法：
 *   node wb-cdp-runner.mjs                # 常驻：连上就应用；断开 3s 后重连（默认）
 *   node wb-cdp-runner.mjs --once         # 应用一次后退出
 *   node wb-cdp-runner.mjs --clean        # 清理（注入节点 + 样式）后退出
 *   node wb-cdp-runner.mjs --port 9335 --verbose
 *
 * 安全：URL 仅打印 pathname 前 32 字符（query 含账号快照，§3.3 脱敏）；
 *       不写 ~/.workbuddy/；清理 = 移除 data-bc-injected 节点 + 我们的 <style>。
 */

import process from 'node:process';
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { createSwitchReceiptHandler } from './wb-switch-receipt.mjs';
import { evaluate, withWorkBuddyConnection } from './wb-connection.mjs';
import { createWorkBuddyGallery } from './wb-gallery.mjs';
import { createWorkBuddyPresentation } from './wb-presentation.mjs';
import { createWorkBuddyLogger } from './wb-runner-log.mjs';
import { readGuardianProcess } from './guardian-process.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 导入 adapter（workspace 名优先，相对 dist 兜底） ─────────────────────
async function loadAdapter() {
  const candidates = [
    '@beauticode/adapter-workbuddy',
    '../packages/adapter-workbuddy/dist/index.js',
  ];
  for (const c of candidates) {
    try { return await import(c); } catch { /* 试下一个 */ }
  }
  throw new Error('无法导入 @beauticode/adapter-workbuddy —— 先跑 tsc 编译该包');
}
const A = await loadAdapter();
const core = await import('../packages/core/dist/index.js');
const {
  BACKGROUND_BAR_INJECTION, BACKGROUND_BAR_CLEANUP, BACKGROUND_BAR_STYLE_ID,
  buildContractCss, readTheme,
  TOKEN_SCAN_EXPRESSION, buildTokenOverlayCss, TOKEN_OVERLAY_STYLE_ID,
  HARDCODED_SURFACE_SCAN_EXPRESSION, buildHardcodedSurfaceCss,
  buildStyleKeeperExpression,
  pickWorkBuddyTarget, assertLoopbackDebuggerUrl, safeTargetLabel,
  ensureWorkBuddyCdp,
} = A;
for (const [k, v] of Object.entries({
  BACKGROUND_BAR_INJECTION, BACKGROUND_BAR_CLEANUP, buildContractCss, readTheme,
  TOKEN_SCAN_EXPRESSION, buildTokenOverlayCss, TOKEN_OVERLAY_STYLE_ID,
  HARDCODED_SURFACE_SCAN_EXPRESSION, buildHardcodedSurfaceCss, buildStyleKeeperExpression,
  pickWorkBuddyTarget, assertLoopbackDebuggerUrl, safeTargetLabel,
  ensureWorkBuddyCdp,
})) {
  if (typeof v !== 'string' && typeof v !== 'function') {
    process.stderr.write(`adapter 导出形状不对：${k}\n`); process.exit(2);
  }
}

// ── 参数 ──────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const o = { port: 0, once: false, clean: false, verbose: false, help: false, watchdog: false, noLaunch: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') o.port = parseInt(argv[++i], 10);
    else if (a === '--wallpaper') o.wallpaper = argv[++i];
    else if (a === '--once') o.once = true;
    else if (a === '--clean') o.clean = true;
    else if (a === '--verbose' || a === '-v') o.verbose = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--watchdog') o.watchdog = true;
    else if (a === '--no-launch') o.noLaunch = true;
    else if (a.startsWith('--port=')) o.port = parseInt(a.slice(7), 10);
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(
    '用法：node wb-cdp-runner.mjs [--port 9335] [--once] [--clean] [--verbose] [--watchdog] [--no-launch]\n' +
    '  默认常驻：仅修复 10 秒内新启动且没有 CDP 的 WorkBuddy；主动退出后不会重开\n' +
    '  --once   应用一次后退出    --clean  清理后退出    --watchdog 崩溃拉起\n' +
    '  --no-launch  不启动/重启宿主，缺 CDP 时失败退出\n');
  process.exit(0);
}
let PORT = args.port || parseInt(process.env.WORKBUDDY_REMOTE_DEBUGGING_PORT || '9335', 10);
// 默认壁纸：舞台没有媒体时自动铺上（否则透明面透出的是 #101114 纯色，
// 看起来就像"不透明没生效"——实测踩过）。--wallpaper 可换。
const DEFAULT_WALLPAPER = args.wallpaper
  || path.join(REPO, 'assets', 'themes', 'internal-beyond', 'bg-canvas-4k.webp');

const LINUX_DATA_HOME = process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
  ? process.env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share');
const log = createWorkBuddyLogger({
  // Linux keeps logs beside core's XDG data root (~/.local/share/beautiCode).
  file: process.platform === 'linux' && !process.env.LOCALAPPDATA
    ? path.join(LINUX_DATA_HOME, 'beautiCode', 'logs', 'wb-runner.log')
    : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'beauticode', 'logs', 'wb-runner.log'),
  debug: args.verbose,
});
log.info('runner-started');
const themeNameKey = crypto.randomBytes(32);
const diagnostics = { pending: null };
function safeErrorCode(error) {
  const code = String(error?.code || 'error');
  return /^[A-Za-z_0-9-]{1,32}$/.test(code) ? code : 'error';
}
const enableBackgroundSwitchReceipt = createSwitchReceiptHandler({ core, log, safeErrorCode });

// ── 皮肤商城（DSH gallery 对齐）：本地服务 + 浏览器商城页 ─────────────
// 公用皮肤 = 内置素材 + 用户皮肤目录（~/Library/Application Support/beauticode/skins）。
// 浏览器里点卡片 → /apply → 经 CDP 应用到 WorkBuddy 面板（__bcApplyBackgroundPath）。
const GALLERY_PORT_BASE = 9337;
const GALLERY_TOKEN = crypto.randomBytes(16).toString('hex');
const SKIN_ID = core.SKIN_ID_PATTERN;
const CENTER_URL = core.SKIN_CENTER_ORIGIN;
// Must match wb-setup.mjs DATA_DIR (port file, owner record, panel state).
const DATA_DIR = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'beauticode')
  : process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'beauticode')
    : path.join(process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
      ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config'), 'beauticode');
const ENV_KEY = 'WORKBUDDY_REMOTE_DEBUGGING_PORT';
const PORT_FILE = path.join(DATA_DIR, 'workbuddy-port.json');
const RUNNER_PID_FILE = path.join(DATA_DIR, 'wb-runner.pid');
function readConfiguredPort() {
  try {
    const value = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8')).port;
    const port = Number(value);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch { return null; }
}
let lastPersistedPort = readConfiguredPort();
function persistPortSelection(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const next = JSON.stringify({ port, updatedAt: new Date().toISOString() }) + '\n';
  try { fs.writeFileSync(PORT_FILE, next, { encoding: 'utf8', mode: 0o600 }); } catch { /* best effort */ }
  if (process.platform === 'win32' && lastPersistedPort !== port) {
    lastPersistedPort = port;
    execFile('setx', [ENV_KEY, String(port)], { windowsHide: true }, () => {});
  }
}
if (!args.port) {
  const configured = readConfiguredPort();
  if (configured) PORT = configured;
}
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const gallery = createWorkBuddyGallery({
  core, log, safeErrorCode, DATA_DIR, GALLERY_PORT_BASE, GALLERY_TOKEN, CENTER_URL, diagnostics,
});
const { startGalleryServer, assertStableMedia, validateLocalMedia } = gallery;
const { startWatcher, injectBackgroundUi, updateGalleryConfig, applyAll, cleanupAll } =
  createWorkBuddyPresentation({
    A, core, log, safeErrorCode, themeNameKey, diagnostics, gallery,
    GALLERY_PORT_BASE, GALLERY_TOKEN, CENTER_URL, STATE_FILE, DEFAULT_WALLPAPER,
  });

// ── 原生文件选择器（DSH「宿主接管文件选择」的移植） ────────────────────
// WorkBuddy renderer 拦程序化 file chooser（Page.fileChooserOpened 未触发），
// 所以面板「选择文件」只发 __bcPickRequest，由守护开系统原生对话框并回填路径。
import { platform } from 'node:os';

async function pickFileNative() {
  // 注意：回调里不能引用外层 await 解构的 stdout（TDZ → ReferenceError 当场崩掉守护，
  // 实测踩过：用户一选完文件守护就死，KeepAlive 拉回来时注入已被清理）。回调参数独立命名。
  if (platform() === 'darwin') {
    return await new Promise((resolve, reject) => {
      execFile('osascript', ['-e',
        `POSIX path of (choose file with prompt "选择背景图片或视频" of type {${[...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].map(ext => '"' + ext.slice(1) + '"').join(',')}})`],
        (err, so) => err ? reject(err) : resolve(String(so).trim()));
    });
  }
  if (platform() === 'win32') {
    const ps = [
      "$ErrorActionPreference='Stop'",
      // Windows PowerShell 5 writes redirected console output in the active
      // OEM code page by default. Node decodes the pipe as UTF-8, so a media
      // path containing Chinese characters used to arrive as U+FFFD and the
      // renderer later reported MEDIA_ERR_SRC_NOT_SUPPORTED. Pin both output
      // channels to UTF-8 before the dialog prints its selected path.
      "$OutputEncoding=New-Object System.Text.UTF8Encoding($false)",
      "[Console]::OutputEncoding=$OutputEncoding",
      "Add-Type -AssemblyName System.Windows.Forms",
      "Add-Type -AssemblyName System.Drawing",
      "[System.Windows.Forms.Application]::EnableVisualStyles()",
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.Text='beautiCode 文件选择器'",
      "$owner.FormBorderStyle=[System.Windows.Forms.FormBorderStyle]::FixedToolWindow",
      "$owner.ShowInTaskbar=$false",
      "$owner.StartPosition=[System.Windows.Forms.FormStartPosition]::CenterScreen",
      "$owner.Size=[System.Drawing.Size]::new(1,1)",
      "$owner.Opacity=0.01",
      "$owner.TopMost=$true",
      "$d=New-Object System.Windows.Forms.OpenFileDialog",
      `$d.Filter='媒体|${[...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].map(ext => '*' + ext).join(';')}'`,
      "$d.Multiselect=$false",
      "$d.CheckFileExists=$true",
      "$d.RestoreDirectory=$true",
      "$d.Title='选择背景图片或视频'",
      "try { [void]$owner.Show(); [void]$owner.Hide(); [void]$owner.Show(); [void]$owner.Activate(); [void]$owner.BringToFront(); [System.Windows.Forms.Application]::DoEvents(); $r=$d.ShowDialog($owner); if($r -eq [System.Windows.Forms.DialogResult]::OK){ [Console]::WriteLine($d.FileName) } } finally { $d.Dispose(); $owner.Close(); $owner.Dispose() }",
    ].join('; ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const out = await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, maxBuffer: 1 << 20 },
        (err, so) => err ? reject(err) : resolve(String(so).trim()));
    });
    if (!out) throw new Error('cancel');
    return out;
  }
  // Linux：zenity 优先，kdialog 回退（KDE 桌面常无 zenity）
  const out = await new Promise((resolve, reject) => {
    execFile('zenity', ['--file-selection', '--title', '选择背景图片或视频', '--file-filter', [...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].map(ext => '*'+ext).join(' ')],
      (err, so) => {
        if (!err) return resolve(String(so).trim());
        execFile('kdialog', ['--getopenfilename', '.', [...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].map(ext => '*'+ext).join(' '),
          '::选择背景图片或视频'], (e2, s2) => e2 ? reject(e2) : resolve(String(s2).trim()));
      });
  });
  if (!out) throw new Error('cancel');
  return out;
}

/** 专用快轮询（150ms）：面板「选择文件」请求 → 原生选择器 → 回填路径。
 *  之前 600ms 的轮询延迟是"开选择器卡顿感"的主要可去除成分（实测 osascript
 *  本身仅 ~20ms；对话框首次初始化是系统成本，无法消除，但即时反馈可掩盖）。 */
function startPickWatcher(c) {
  let busy = false;
  return setInterval(async () => {
    if (busy) return; busy = true;
    try {
      const want = await evaluate(c, 'window.__bcPickRequest || 0');
      if (!want) return;
      await evaluate(c, 'window.__bcPickRequest = 0');
      log.info('面板请求文件选择器 → 打开系统对话框');
      let picked = '';
      try { picked = await pickFileNative(); } catch { picked = ''; }
      if (!picked) {
        await evaluate(c, 'window.__bcBackgroundMsg && window.__bcBackgroundMsg("已取消选择。")');
        return;
      }
      const checked = await validateLocalMedia(picked);
      picked = checked.path;
      assertStableMedia(picked, checked.identity);
      log.info('file-selected');
      // DSH/Codex 回落路径：不走 file://（视频/权限不可靠），
      // 用 DOM.setFileInputFiles 把真实 File 塞进隐藏 input，再派发 change，
      // 页面 applyBlob 走 blob: URL —— 与路径编码、TCC、CSP 全部解耦。
      // 真实路径先行传递：payload 的 applyBlob 读它记入持久状态（媒体显示仍走
      // blob URL 不变）——否则路径在 setFileInputFiles→blob 链路中丢失，重启无法恢复
      await evaluate(c, 'window.__bcPendingPickPath = ' + JSON.stringify(picked));
      await c.send('DOM.enable');
      const doc = await c.send('DOM.getDocument', { depth: 1 });
      const q = await c.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: '#beauticode-workbuddy-bg-panel [data-id="fileInput"]',
      });
      if (!q.result?.nodeId && !q.nodeId) throw new Error('找不到隐藏的文件输入框');
      const nodeId = q.result?.nodeId || q.nodeId;
      await c.send('DOM.setFileInputFiles', { files: [picked], nodeId });
      assertStableMedia(picked, checked.identity);
      await evaluate(c,
        'document.querySelector(\'#beauticode-workbuddy-bg-panel [data-id="fileInput"]\')' +
        '.dispatchEvent(new Event("change", { bubbles: true }));');
      log.info('已回填并触发导入');
    } catch (e) { log.debug('picker-error', safeErrorCode(e)); }
    finally { busy = false; }
  }, 150);
}

// ── 单次连接生命周期 ──────────────────────────────────────────────────
async function session() {
  return withWorkBuddyConnection({
    port: PORT, pickWorkBuddyTarget, assertLoopbackDebuggerUrl, clean: args.clean,
    run: async c => {
      log.info('target-connected');
      if (args.clean) { await cleanupAll(c); return; }
      gallery.attach(c);
      try {
        await runConnected(c);
      } finally {
        gallery.detach(c);
        if (activeSession.c === c) {
          clearInterval(activeSession.poll);
          clearInterval(activeSession.pickPoll);
          activeSession = { c: null, poll: null, pickPoll: null };
        }
      }
    },
  });
}

async function runConnected(c) {
  const state = { lastThemeFp: '', panelOpen: false, lastCompatibilityFp: '' };
  const galleryReady = startGalleryServer(async (selection) => {
    const applied = await evaluate(c, 'window.__bcApplyBackgroundPath && window.__bcApplyBackgroundPath(' + JSON.stringify(selection.file) + ',' + JSON.stringify({ themeName: selection.name, provenance: selection.provenance }) + ')');
    if (applied !== true) throw new Error('WorkBuddy 背景入口未就绪。');
  });
  // Mount the entry as soon as the target is usable. Catalog listener setup
  // and the expensive token/surface scans continue in parallel; a late port
  // choice is pushed into the already-mounted entry below.
  if (!args.once) await enableBackgroundSwitchReceipt(c);
  await injectBackgroundUi(c);
  void galleryReady.then(() => updateGalleryConfig(c));
  await applyAll(c, { injectUi: false });

  if (args.once) return;

  c.onEvent((m) => {
    if (m.method === 'Page.loadEventFired') {
      log.info('页面重载 → 重新应用');
      applyAll(c).catch((e) => log.warn('reapply-error', safeErrorCode(e)));
    }
  });
  const poll = startWatcher(c, state);
  const pickPoll = startPickWatcher(c);
  activeSession = { c, poll, pickPoll };
  log.info('守护运行中（1.5s 轮询 + 150ms 取件轮询 + 断线重连）；Ctrl+C 清理并退出');

  await new Promise((resolve, reject) => {
    const closed = () => reject(Object.assign(new Error('ws-closed'), { code: 'WS_CLOSED' }));
    if (c.ws.readyState !== WebSocket.OPEN) closed();
    else c.ws.addEventListener('close', closed, { once: true });
  });
}

let activeSession = { c: null, poll: null, pickPoll: null };
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(sig + ' → 清理并退出');
  clearInterval(activeSession.poll);
  clearInterval(activeSession.pickPoll);
  if (activeSession.c) await cleanupAll(activeSession.c).catch(() => {});
  try { activeSession.c?.close(); } catch {}
  try { gallery.close(); } catch {}
  process.exit(0);
}

async function runWatchdog() {
  if (args.once || args.clean) {
    throw new Error('--watchdog 不能与 --once 或 --clean 同时使用');
  }
  let child = null;
  let stopping = false;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const owner = {
    schema: 'beauticode.wb-runner/v1', pid: process.pid,
    startedAtMs: Date.now(), image: process.execPath,
    runner: fileURLToPath(import.meta.url), pidFile: RUNNER_PID_FILE,
  };
  owner.createdAtMs = readGuardianProcess(process.pid)?.createdAtMs;
  fs.writeFileSync(RUNNER_PID_FILE, JSON.stringify(owner), 'utf8');
  const releasePid = () => {
    try {
      if (JSON.parse(fs.readFileSync(RUNNER_PID_FILE, 'utf8')).pid === process.pid) {
        fs.rmSync(RUNNER_PID_FILE, { force: true });
      }
    } catch { /* already gone */ }
  };
  const start = () => {
    if (stopping) return;
    const childArgs = process.argv.slice(2).filter((a) => a !== '--watchdog');
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...childArgs], {
      stdio: 'inherit',
      env: process.env,
      windowsHide: true,
    });
    child.on('exit', (code, signal) => {
      if (stopping) process.exit(code ?? 0);
      log.warn(`runner 退出（${code ?? signal}），3s 后拉起`);
      setTimeout(start, 3000);
    });
  };
  const stop = () => {
    stopping = true;
    releasePid();
    if (child?.pid) {
      try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    setTimeout(() => process.exit(0), 800);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('exit', releasePid);
  start();
  await new Promise(() => {});
}

async function main() {
  if (args.watchdog) {
    await runWatchdog();
    return;
  }
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  if (!args.clean) {
    try {
      const ensured = await ensureWorkBuddyCdp({
        preferredPort: PORT,
        launch: !args.noLaunch,
        launchIfMissing: false,
        restartIfBlind: !args.noLaunch,
        repairWindowMs: 10_000,
        timeoutMs: args.once ? 15_000 : 40_000,
        log,
      });
      PORT = ensured.port;
      if (ensured.launched || ensured.restarted) {
        log.info(`WorkBuddy CDP 已就绪：127.0.0.1:${PORT}${ensured.restarted ? '（已重启）' : '（已启动）'}`);
      }
    } catch (e) {
      if (args.once || args.noLaunch) { log.error('fatal: ' + e.message); process.exit(1); }
      log.warn('启动检测暂未就绪：' + e.message.slice(0, 160) + ' —— 3s 后重试');
    }
  }
  let lastDisconnectKey = '';
  let lastEnsureKey = '';
  for (;;) {
    let reconnectDelayMs = 3_000;
    try {
      if (!lastDisconnectKey) log.info(`连接 http://127.0.0.1:${PORT} …`);
      await session();
      if (args.clean || args.once) process.exit(0);
      lastDisconnectKey = '';
      lastEnsureKey = '';
    } catch (e) {
      if (args.once) { log.error('fatal: ' + e.message); process.exit(1); }
      const disconnectMsg = '连接断开（' + e.message.slice(0, 80) + '），3s 后重试';
      if (disconnectMsg !== lastDisconnectKey) {
        log.warn(disconnectMsg);
        lastDisconnectKey = disconnectMsg;
      } else {
        log.debug(disconnectMsg);
      }
      if (!args.noLaunch) {
        try {
          const ensured = await ensureWorkBuddyCdp({
            preferredPort: PORT,
            launch: true,
            launchIfMissing: false,
            restartIfBlind: true,
            repairWindowMs: 10_000,
            timeoutMs: 20_000,
            log,
          });
          PORT = ensured.port;
          lastEnsureKey = '';
        } catch (ensureErr) {
          const ensureMsg = 'WorkBuddy 尚未恢复：' + ensureErr.message.slice(0, 120);
          if (ensureMsg !== lastEnsureKey) {
            log.warn(ensureMsg);
            lastEnsureKey = ensureMsg;
          } else {
            log.debug(ensureMsg);
          }
        }
      }
    }
    if (args.once) process.exit(0);
    await new Promise((r) => setTimeout(r, reconnectDelayMs));
  }
}
main().catch((e) => { log.error('fatal: ' + (e.stack || e.message)); process.exit(1); });
