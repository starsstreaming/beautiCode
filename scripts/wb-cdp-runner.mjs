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
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { shouldApplyDefaultWallpaper } from './wb-startup-media.mjs';
import { createWorkBuddyLogger } from './wb-runner-log.mjs';
import { compareThemeNameStages } from './wb-theme-name-diagnostic.mjs';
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
const CONTRACT_STYLE_ID = A.STYLE_ID || 'beauticode-contract-style';
const HARDCODED_STYLE_ID = 'beauticode-hardcoded-style';
const APPLY_IDS = [CONTRACT_STYLE_ID, TOKEN_OVERLAY_STYLE_ID, HARDCODED_STYLE_ID];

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
let pendingNameDiagnostic = null;
function safeErrorCode(error) {
  const code = String(error?.code || 'error');
  return /^[A-Za-z_0-9-]{1,32}$/.test(code) ? code : 'error';
}

// ── CDP ───────────────────────────────────────────────────────────────
const MAX_CDP_JSON_BYTES = 1_000_000;
async function fetchBoundedJson(url) {
  const r = await fetch(url, { redirect: 'error' });
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  const declared = Number(r.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_CDP_JSON_BYTES) {
    throw new Error(`CDP JSON exceeded ${MAX_CDP_JSON_BYTES} bytes`);
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_CDP_JSON_BYTES) {
    throw new Error(`CDP JSON exceeded ${MAX_CDP_JSON_BYTES} bytes`);
  }
  return JSON.parse(buf.toString('utf8'));
}
async function fetchTargets(port) {
  const list = await fetchBoundedJson(`http://127.0.0.1:${port}/json/list`);
  if (!Array.isArray(list)) throw new Error('/json/list is not an array');
  if (list.length > 500) throw new Error('/json/list exceeded target count safety cap');
  return list;
}
function openWs(wsUrl, openTimeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const handlers = [];
    const send = (method, params = {}, timeoutMs = 0) => new Promise((res, rej) => {
      const i = ++id;
      const timer = timeoutMs ? setTimeout(() => { pending.delete(i); rej(new Error('CDP command timed out')); }, timeoutMs) : null;
      pending.set(i, { res, rej, timer });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (p.timer) clearTimeout(p.timer);
        m.error ? p.rej(new Error(`${m.error.code || ''} ${m.error.message || ''}`.trim())) : p.res(m.result);
        return;
      }
      if (m.method) for (const cb of handlers) { try { cb(m); } catch {} }
    });
    const onEvent = (cb) => handlers.push(cb);
    let openTimer = null;
    if (openTimeoutMs > 0) openTimer = setTimeout(() => { ws.close(); reject(new Error('CDP WebSocket open timed out')); }, openTimeoutMs);
    ws.addEventListener('open', () => {
      if (openTimer) clearTimeout(openTimer);
      resolve({ ws, send, onEvent, close: () => ws.close() });
    }, { once: true });
    ws.addEventListener('error', (event) => {
      if (openTimer) clearTimeout(openTimer);
      const detail = 'message' in event && typeof event.message === 'string' && event.message;
      reject(new Error(`WS error: ${detail || 'connection failed'}`));
    }, { once: true });
    ws.addEventListener('close', () => {
      for (const p of pending.values()) { if (p.timer) clearTimeout(p.timer); p.rej(new Error('CDP WebSocket disconnected')); }
      pending.clear();
    });
  });
}
async function evaluate(c, expression, timeoutMs = 0, contextId) {
  const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, contextId }, timeoutMs);
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 200));
  return r.result?.value;
}

const BACKGROUND_SWITCH_BINDING = '__bcRecordBackgroundSwitch';
async function enableBackgroundSwitchReceipt(c) {
  const binding = core.STAR_BROWSER_BINDING;
  let grant;

  async function openProject({ payload, executionContextId }) {
    if (payload !== '' || !grant || grant.contextId !== executionContextId || grant.pending) return;
    const offer = grant;
    offer.pending = true;
    try {
      const active = await evaluate(c,
        "window === window.top && !!document.getElementById('beauticode-star-invitation') && typeof window.__beauticodeStarBrowserResult === 'function'",
        2000, executionContextId);
      if (active !== true || grant !== offer) return;
      let opened = false;
      try {
        await core.openStarProjectInDefaultBrowser();
        opened = true;
        grant = undefined;
      } catch (error) {
        log.debug('star-invitation-browser-error', safeErrorCode(error));
      }
      await evaluate(c, `window.__beauticodeStarBrowserResult?.(${opened})`, 2000, executionContextId);
    } finally {
      offer.pending = false;
    }
  }

  const browserBindingReady = await c.send('Runtime.addBinding', { name: binding }, 2000)
    .then(() => true)
    .catch((error) => {
      log.debug('star-invitation-browser-binding-error', safeErrorCode(error));
      return false;
    });
  async function offerStarInvitation(contextId) {
    if (!browserBindingReady) return;
    const offer = { contextId, pending: false };
    grant = offer;
    try {
      await evaluate(c, core.buildStarInvitationExpression('binding'), 2000, contextId);
    } catch (error) {
      if (grant === offer) grant = undefined;
      throw error;
    }
  }

  c.onEvent((message) => {
    if (message.method !== 'Runtime.bindingCalled') return;
    if (message.params?.name === binding) {
      void openProject(message.params).catch((error) => log.debug('star-invitation-browser-result-error', safeErrorCode(error)));
    } else if (message.params?.name === BACKGROUND_SWITCH_BINDING) {
      void recordBackgroundSwitchReceipt(c, message.params, offerStarInvitation).catch((error) => {
        log.debug('star-invitation-error', safeErrorCode(error));
      });
    }
  });
  await c.send('Runtime.addBinding', { name: BACKGROUND_SWITCH_BINDING }, 2000).catch((error) => {
    log.debug('star-invitation-binding-error', safeErrorCode(error));
  });
}

async function attachPreviewFileWb(c, filePath, inputId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await c.send('DOM.enable', {}, 3000);
      let nodeId = 0;
      const evalRes = await c.send('Runtime.evaluate', {
        expression: "document.getElementById(" + JSON.stringify(inputId) + ")",
        returnByValue: false,
      }, 3000).catch(() => null);
      const objectId = evalRes?.result?.objectId;
      if (objectId) {
        try {
          const reqNode = await c.send('DOM.requestNode', { objectId }, 3000).catch(() => null);
          nodeId = reqNode?.nodeId || 0;
        } finally {
          await c.send('Runtime.releaseObject', { objectId }, 1500).catch(() => {});
        }
      }
      if (!nodeId) {
        const doc = await c.send('DOM.getDocument', { depth: 1 }, 3000);
        const q = await c.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: '#' + inputId,
        }, 3000);
        nodeId = q.result?.nodeId || q.nodeId || 0;
      }
      if (!nodeId) {
        if (attempt === 0) { await new Promise((r) => setTimeout(r, 60)); continue; }
        return false;
      }
      await c.send('DOM.setFileInputFiles', { files: [filePath], nodeId }, 3000);
      return true;
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 60));
    }
  }
  return false;
}

async function enableControlCenter(c) {
  const binding = core.CONTROL_CENTER_BINDING;
  await c.send('Runtime.addBinding', { name: binding }, 2000).catch(() => {});
  const backend = core.createControlCenterBackend({
    host: 'workbuddy',
    listCurrentHostThemes: async () => {
      const raw = await evaluate(c, 'window.__bcPersistGet ? window.__bcPersistGet() : null', 3000).catch(() => null);
      if (typeof raw !== 'string') return null;
      const state = JSON.parse(raw);
      const themes = Array.isArray(state?.themes) ? state.themes : [];
      return themes.map((t) => ({
        id: String(t.id),
        name: String(t.name),
        type: t.type === 'video' ? 'video' : t.type === 'scene' ? 'scene' : 'image',
        path: typeof t.path === 'string' ? t.path : undefined,
        current: !state.cleared && state.activeThemeId === t.id && state.wallpaper === t.path,
        local: t.type !== 'scene',
        favorite: t.favorite === true,
        tags: Array.isArray(t.tags) ? t.tags : [],
        savedAt: typeof t.savedAt === 'string' ? t.savedAt : '',
        lastUsedAt: typeof t.lastUsedAt === 'string' ? t.lastUsedAt : '',
      }));
    },
    applyCurrentHostTheme: async (input) => {
      let targetPath = input.filePath;
      let themeName = input.name;
      if (input.themeId && !targetPath) {
        const raw = await evaluate(c, 'window.__bcPersistGet ? window.__bcPersistGet() : null', 3000);
        const state = raw ? JSON.parse(raw) : null;
        const found = Array.isArray(state?.themes) ? state.themes.find((t) => t.id === input.themeId) : null;
        if (!found?.path) return { ok: false, error: '未找到该主题的本地文件。' };
        targetPath = found.path;
        themeName = found.name;
      }
      if (!targetPath) return { ok: false, error: '缺少壁纸文件路径。' };
      const checked = await validateLocalMedia(targetPath);
      const applied = await evaluate(
        c,
        `window.__bcApplyBackgroundPath && window.__bcApplyBackgroundPath(${JSON.stringify(checked.path)}, ${JSON.stringify(input.filePath ? { themeName: themeName || '跨宿主主题' } : { themeId: input.themeId })})`,
        35000,
      );
      return applied ? { ok: true, message: `已应用「${themeName || '背景'}」到 WorkBuddy。` } : { ok: false, error: 'WorkBuddy 背景入口未就绪。' };
    },
    clearBackground: async () => {
      const res = await evaluate(c, 'window.__bcControlClear ? window.__bcControlClear() : { ok: false, error: "入口未就绪。" }', 5000);
      return res || { ok: false, error: '清除背景失败。' };
    },
    pickMedia: async () => {
      try {
        const picked = await pickFileNative();
        if (!picked) return { cancelled: true };
        return { cancelled: false, path: picked, name: path.basename(picked) };
      } catch {
        return { cancelled: true };
      }
    },
    importLocalMedia: async ({ filePath, themeName }) => {
      const checked = await validateLocalMedia(filePath);
      const applied = await evaluate(
        c,
        `window.__bcApplyBackgroundPath && window.__bcApplyBackgroundPath(${JSON.stringify(checked.path)}, ${JSON.stringify({ themeName })})`,
        35000,
      );
      return applied ? { ok: true, message: `已将「${themeName}」设为背景。` } : { ok: false, error: '导入应用失败。' };
    },
    editCurrentHostTheme: async (themeId, patch) => {
      return await evaluate(c, `window.__bcControlEditTheme ? window.__bcControlEditTheme(${JSON.stringify(themeId)}, ${JSON.stringify(patch)}) : { ok: false, error: "入口未就绪。" }`, 5000);
    },
    deleteCurrentHostTheme: async (themeId) => {
      return await evaluate(c, `window.__bcControlDeleteTheme ? window.__bcControlDeleteTheme(${JSON.stringify(themeId)}) : { ok: false, error: "入口未就绪。" }`, 5000);
    },
    relinkCurrentHostTheme: async (themeId, filePath) => {
      const checked = await validateLocalMedia(filePath);
      return await evaluate(c, `window.__bcControlRelinkTheme ? window.__bcControlRelinkTheme(${JSON.stringify(themeId)}, ${JSON.stringify(checked.path)}) : { ok: false, error: "入口未就绪。" }`, 35000);
    },
    attachPreviewFile: (filePath, inputId) => attachPreviewFileWb(c, filePath, inputId),
    onlineCatalog: async (query, signal) => {
      const skins = await core.listApprovedSkins({ query, signal });
      for (const skin of skins) skinRegistry.set(skin.id, skin);
      return { ok: true, skins, url: CENTER_URL };
    },
    onlineInstall: async (skinId, signal) => {
      return await installOnlineSkinWorkBuddy(skinId, { connection: c, signal });
    },
  });
  c.onEvent((message) => {
    if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== binding) return;
    void (async () => {
      const parsed = core.parseControlCenterBindingPayload(message.params?.payload);
      if (!parsed) return;
      const ctxId = message.params?.executionContextId;
      if (!Number.isInteger(ctxId)) return;
      if (await evaluate(c, 'window === window.top', 2000, ctxId).catch(() => false) !== true) return;
      const { id, request: req } = parsed;
      let ok = false, reply;
      try {
        const finalized = core.finalizeControlCenterBindingResult(await backend.handle(req));
        ok = finalized.ok;
        reply = finalized.payload;
      } catch (error) {
        ok = false;
        reply = { ok: false, error: core.sanitizeControlCenterError(error) };
      }
      await evaluate(c, `window.__beauticodeControlCenterReply?.(${JSON.stringify(id)},${ok ? 'true' : 'false'},${JSON.stringify(reply)})`, 5000).catch(() => {});
    })();
  });
}

async function recordBackgroundSwitchReceipt(c, { payload, executionContextId }, offerStarInvitation) {
  if (typeof payload !== 'string' || payload.length > 65_536 || !Number.isInteger(executionContextId)) return;
  const change = JSON.parse(payload);
  if (typeof change?.previous !== 'string' || typeof change.next !== 'string' ||
      !path.isAbsolute(change.previous) || !path.isAbsolute(change.next)) return;
  if (await evaluate(c, 'window === window.top', 2000, executionContextId) !== true) return;
  const normalize = (value) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
  const show = await core.recordBackgroundSwitch({
    previous: normalize(change.previous), next: normalize(change.next), outcome: 'applied',
  });
  if (show) await offerStarInvitation(executionContextId);
}

function setStyleExpr(id, css) {
  return `(function(){
var id=${JSON.stringify(id)}, css=${JSON.stringify(css)};
var el=document.getElementById(id);
if(!el){el=document.createElement('style');el.id=id;el.setAttribute('data-bc-injected','beauticode');document.head.appendChild(el);}
el.textContent=css;return 'style:'+id;})()`;
}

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


let galleryConn = null;
let galleryPort = null;
let galleryServer = null;
let galleryApplyFn = null;
const skinRegistry = new Map();
const enqueueGalleryApply = core.createSerialTaskQueue();

/**
 * @param {string} skinId
 * @param {{ connection?: typeof galleryConn, applyFn?: typeof galleryApplyFn, signal?: AbortSignal }} [options]
 */
function installOnlineSkinWorkBuddy(skinId, { connection = galleryConn, applyFn = galleryApplyFn, signal } = {}) {
  const isCurrent = () => Boolean(
    connection &&
    applyFn &&
    connection === galleryConn &&
    applyFn === galleryApplyFn &&
    (!connection.ws || connection.ws.readyState === WebSocket.OPEN),
  );
  return enqueueGalleryApply(async () => {
    if (!isCurrent()) {
      return { ok: false, error: '守护未连接 WorkBuddy，请稍后重试。' };
    }
    let canConfirmFromDisk = false;
    const res = await core.installApprovedSkinToStateHost({
      versionedTarget: true,
      skinId,
      dataDir: DATA_DIR,
      hostLabel: 'WorkBuddy',
      cachedSkin: skinRegistry.get(skinId) || null,
      signal,
      stallTimeoutMs: 60_000,
      applyTimeoutMs: 30_000,
      isCurrent,
      apply: async ({ file, name, provenance, requestId, signal: applySignal }) => {
        // A pre-existing selection of this same path cannot prove a new commit.
        try {
          const previous = fs.existsSync(STATE_FILE) ? readPersistState(STATE_FILE)?.wallpaper : null;
          canConfirmFromDisk = previous == null || (typeof previous === 'string' &&
            path.resolve(previous).toLowerCase() !== path.resolve(file).toLowerCase());
        } catch {}
        await applyFn({ file, name, provenance, requestId, signal: applySignal });
      },
      verifyApplied: async ({ file, requestId }) => {
        if (isCurrent()) {
          try {
            const state = await evaluate(
              connection,
              `window.__bcCancelBackgroundApply ? window.__bcCancelBackgroundApply(${JSON.stringify(requestId)}) : null`,
              3000,
            );
            if (state?.status === 'committed') return 'committed';
            if (state?.status === 'cancelled-not-committed' || state?.status === 'failed-not-committed') {
              return 'not-committed';
            }
          } catch {}
        }
        if (!canConfirmFromDisk) return 'unknown';
        try {
          const disk = readPersistState(STATE_FILE);
          if (
            disk &&
            typeof disk.wallpaper === 'string' &&
            path.resolve(disk.wallpaper).toLowerCase() === path.resolve(file).toLowerCase()
          ) {
            return 'committed';
          }
        } catch {}
        return 'unknown';
      },
      onApplied: async ({ file, skin }) => {
        const renderer = await evaluate(connection, `(() => {
          const raw = window.__bcPersistGet && window.__bcPersistGet();
          if (!raw) return null;
          const state = JSON.parse(raw);
          return state.themes?.find(t => t.id === state.activeThemeId)?.name ?? null;
        })()`, 2500).catch(() => null);
        if (!isCurrent()) throw new Error('窗口连接已失效，请重试。');
        pendingNameDiagnostic = { catalog: skin.name, renderer, file, at: Date.now() };
        log.info('skin-center-applied');
      },
    });
    skinRegistry.set(res.skin.id, res.skin);
    return { ok: true, message: res.message };
  });
}

function mediaIdentity(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function assertStableMedia(file, expectedIdentity) {
  const logical = path.resolve(String(file || ''));
  const logicalInfo = fs.lstatSync(logical);
  if (logicalInfo.isSymbolicLink()) throw new Error('媒体路径不能是符号链接。');
  const resolved = fs.realpathSync.native(logical);
  const info = fs.lstatSync(resolved);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('媒体路径不是普通文件。');
  if (expectedIdentity && mediaIdentity(info) !== expectedIdentity) {
    throw new Error('媒体文件在应用前发生变化。');
  }
  return { path: resolved, identity: mediaIdentity(info) };
}

async function validateLocalMedia(file) {
  const logical = path.resolve(String(file || ''));
  const ext = path.extname(logical).toLowerCase();
  const video = core.isVideoExtension(ext);
  if (!video && !core.IMAGE_EXTENSIONS.some(allowed => allowed === ext)) {
    throw new Error('不支持的媒体格式。');
  }
  const first = assertStableMedia(logical);
  const checked = video
    ? await core.validateVideoFile(first.path, { mode: 'fast' })
    : await core.validateImageFile(first.path, { mode: 'fast' });
  const stable = assertStableMedia(checked.filePath, first.identity);
  return { path: stable.path, identity: stable.identity };
}

async function buildCatalog() {
  skinRegistry.clear();
  const skins = await core.listApprovedSkins();
  for (const skin of skins) skinRegistry.set(skin.id, skin);
  return skins;
}

function galleryPage() {
  const tokenJson = JSON.stringify(GALLERY_TOKEN);
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>beauticode 皮肤商城</title><style>
body{margin:0;background:#101114;color:rgba(228,228,228,.92);font:15px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
header{padding:16px 22px;border-bottom:.5px solid rgba(255,255,255,.12);background:rgb(36,36,36)}
h1{margin:0;font-size:15px;font-weight:500}
header p{margin:4px 0 0;font-size:12px;color:rgba(228,228,228,.55)}
main{padding:16px 22px;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}
.card{border:.5px solid rgba(255,255,255,.14);outline:.5px solid rgba(255,255,255,.07);outline-offset:-.5px;border-radius:14px;overflow:hidden;background:rgb(36,36,36);cursor:pointer;text-align:left;color:rgba(228,228,228,.92);padding:0;font:inherit}
.card:hover{background:rgba(255,255,255,.09)}
.card img,.card video{width:100%;aspect-ratio:16/10;object-fit:cover;display:block;background:rgb(24,24,24)}
.card span{display:block;padding:8px 10px;font-size:13px}
#msg{padding:10px 22px;min-height:20px;color:rgba(228,228,228,.55);font-size:12px}
</style></head><body>
<header><h1>beauticode 皮肤商城</h1><p>公用皮肤 · 点卡片直接应用到 WorkBuddy · 把文件放进皮肤目录可上架自己的皮肤</p></header>
<div id="msg">正在读取目录…</div><main id="grid"></main>
<script>
var TOKEN = ${tokenJson};
fetch('/api/catalog?t=' + encodeURIComponent(TOKEN)).then(function(r){return r.json()}).then(function(d){
  var g = document.getElementById('grid');
  document.getElementById('msg').textContent = d.skins.length ? ('共 ' + d.skins.length + ' 款') : '目录是空的';
  (d.skins || []).forEach(function(s){
    var card = document.createElement('button');
    card.className = 'card';
    card.dataset.id = s.id;
    card.dataset.name = s.name || '';
    var media = document.createElement('img');
    media.loading = 'lazy'; media.alt = '';
    media.src = '/media?id=' + encodeURIComponent(s.id) + '&t=' + encodeURIComponent(TOKEN);
    var span = document.createElement('span');
    span.textContent = s.name + (s.type === 'video' ? ' · 视频' : '');
    card.appendChild(media); card.appendChild(span); g.appendChild(card);
  });
  g.addEventListener('click', function(ev){
    var c = ev.target.closest('.card'); if (!c) return;
    document.getElementById('msg').textContent = '正在应用「' + c.dataset.name + '」…';
    fetch('/apply', { method: 'POST', headers: { 'content-type': 'application/json', 'x-beauticode-media-token': TOKEN }, body: JSON.stringify({ id: c.dataset.id }) })
      .then(function(r){return r.json()}).then(function(j){
        document.getElementById('msg').textContent = j.ok ? ('已应用到 WorkBuddy：「' + c.dataset.name + '」') : (j.error || '应用失败');
      }).catch(function(){ document.getElementById('msg').textContent = '应用失败（守护未连接？）'; });
  });
});
</script></body></html>`;
}

function isLoopbackHost(hostHeader) {
  const host = String(hostHeader || '').split(':')[0].toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (origin === 'null') return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

function requestToken(req, url, body) {
  const header = req.headers['x-beauticode-media-token'];
  if (typeof header === 'string' && header) return header;
  if (url.searchParams.get('t')) return url.searchParams.get('t');
  if (body && typeof body.token === 'string') return body.token;
  return '';
}

function deny(res, status, error) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ok: false, error }));
}

function startGalleryServer(applyFn) {
  galleryApplyFn = applyFn;
  if (galleryServer && galleryPort) return Promise.resolve(galleryPort);

  const galleryHandler = (req, res) => {
    if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
      deny(res, 403, 'forbidden origin');
      return;
    }
    const u = core.parseLocalRequestUrl(req, res);
    if (!u) return;
    const allowedOrigin = req.headers.origin && isAllowedOrigin(req.headers.origin) ? req.headers.origin : '';
    if (allowedOrigin) res.setHeader('access-control-allow-origin', allowedOrigin);
    res.setHeader('access-control-allow-headers', 'content-type, x-beauticode-media-token');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
    res.setHeader('content-type', 'application/json; charset=utf-8');

    const tokenOk = requestToken(req, u, null) === GALLERY_TOKEN;
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    if (!tokenOk) { deny(res, 403, 'bad token'); return; }

    if (u.pathname === '/beauticode/gallery' || u.pathname === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(galleryPage());
      return;
    }

    if (u.pathname === '/api/catalog') {
      buildCatalog().then((skins) => res.end(JSON.stringify({ skins, url: CENTER_URL }))).catch((error) => deny(res, 502, error.message));
      return;
    }
    if (u.pathname === '/media') {
      const id = u.searchParams.get('id') || '';
      if (!core.isSafeSkinId(id)) { deny(res, 400, 'bad id'); return; }
      Promise.resolve(skinRegistry.get(id) || core.getApprovedSkin(id)).then(async (skin) => {
        skinRegistry.set(id, skin);
        const download = await core.downloadApprovedAsset(skin, 'image', { directory: path.join(DATA_DIR, 'tmp', 'gallery'), signal: core.responseAbortSignal(res) });
        res.setHeader('content-type', download.contentType || 'application/octet-stream');
        try { await core.streamLocalFile(download.filePath, res); }
        finally { fs.rmSync(download.tempDir, { recursive: true, force: true }); }
      }).catch((error) => deny(res, 502, error.message));
      return;
    }
    if (u.pathname === '/apply') {
      if (req.method !== 'POST') { deny(res, 405, 'POST required'); return; }
      const connection = galleryConn;
      const apply = galleryApplyFn;
      const current = () => connection && apply && connection === galleryConn && apply === galleryApplyFn &&
        (!connection.ws || connection.ws.readyState === WebSocket.OPEN);
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > 4096) { req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => core.guardHttpHandler(async () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
        if (requestToken(req, u, body) !== GALLERY_TOKEN) { deny(res, 403, 'bad token'); return; }
        const id = String(body.id || '');
        if (!core.isSafeSkinId(id)) { deny(res, 400, 'bad id'); return; }
        if (!current()) { deny(res, 503, '守护未连接 WorkBuddy'); return; }
        try {
          const result = await installOnlineSkinWorkBuddy(id, {
            connection, applyFn: apply, signal: core.responseAbortSignal(res),
          });
          if (!result.ok) { deny(res, 409, result.error); return; }
          res.end(JSON.stringify({ ...result, name: skinRegistry.get(id)?.name }));
        } catch (error) { deny(res, 500, core.sanitizeControlCenterError(error)); }
      })(req, res));
      return;
    }
    deny(res, 404, 'not found');
  };

  return new Promise((resolve) => {
    let p = GALLERY_PORT_BASE;
    const tryNext = () => {
      if (p >= GALLERY_PORT_BASE + 9) {
        log.warn('皮肤商城端口耗尽（9337-9345），未启动（其余功能不受影响）');
        resolve(null);
        return;
      }
      const port = p++;
      const server = createServer(core.guardHttpHandler(galleryHandler));
      server.once('error', (e) => {
        if ('code' in e && e.code === 'EADDRINUSE') { log.info(`皮肤商城端口 ${port} 被占，换下一个…`); tryNext(); }
        else { log.warn('skin-center-service-error', safeErrorCode(e)); resolve(null); }
      });
      server.listen(port, '127.0.0.1', () => {
        galleryServer = server;
        galleryPort = port;
        log.info(`皮肤商城 ✓ http://127.0.0.1:${port}/beauticode/gallery（仅本机，需令牌）`);
        resolve(port);
      });
    };
    tryNext();
  });
}

// ── 完整应用序列 ──────────────────────────────────────────────────────
// α 槽变量化：把生成 CSS 里烘焙的「82%, transparent)」统一替换为
// 「var(--bc-surface-alpha-pct, 82%), transparent)」——面板透明度滑杆从此
// 实时驱动（纯 CSS 变量，拖动即生效，无需守护重造）。
const ALPHA_VARIFY = (css) =>
  css.split(' 82%, transparent)').join(' var(--bc-surface-alpha-pct, 82%), transparent)');

function isBlankPersistState(live) {
  return !live || (
    !live.wallpaper && !live.cleared && !live.blob &&
    live.dim == null && live.blur == null && live.alpha == null &&
    (!Array.isArray(live.themes) || live.themes.length === 0) &&
    !live.activeThemeId
  );
}

function galleryConfigExpression() {
  return `window.__bcUpdateGalleryConfig && window.__bcUpdateGalleryConfig(${JSON.stringify({
    port: galleryPort,
    token: GALLERY_TOKEN,
    centerUrl: CENTER_URL,
  })})`;
}

async function injectBackgroundUi(c) {
  const ui = await evaluate(c, BACKGROUND_BAR_INJECTION
    .replace(/__BC_GALLERY_PORT__/g, String(galleryPort || GALLERY_PORT_BASE))
    .replace(/__BC_GALLERY_TOKEN__/g, JSON.stringify(GALLERY_TOKEN))
    .replace(/__BC_CENTER_URL__/g, JSON.stringify(CENTER_URL || '')));
  await evaluate(c, core.buildControlCenterModalScript({ host: 'workbuddy', transport: 'binding' })).catch(() => {});
  log.info('UI ✓（' + JSON.stringify(ui) + '）');
  return ui;
}

async function updateGalleryConfig(c) {
  if (!galleryPort) return false;
  try {
    return await evaluate(c, galleryConfigExpression());
  } catch (error) {
    log.debug('skin-center-config-error', safeErrorCode(error));
    return false;
  }
}

async function applyAll(c, options = {}) {
  // 1) 主题（fail-closed：读不出就不上 CSS，只上 UI 并说明原因）
  const className = await evaluate(c, `[document.documentElement,document.body].filter(Boolean).map(n=>n.className+' '+(n.getAttribute('data-theme')||'')).join(' ')`);
  const theme = readTheme(String(className || ''));
  if (!theme) log.warn('theme-unrecognized; UI-only');

  // 2) 契约 CSS（浅深两套同时烘）
  if (theme) {
    await evaluate(c, setStyleExpr(CONTRACT_STYLE_ID, ALPHA_VARIFY(buildContractCss({ theme }))));
    log.info('contract CSS ✓（' + CONTRACT_STYLE_ID + '）');
  }

  // 3) token 覆盖层（页面侧扫描 → 生成）
  const scanRaw = await evaluate(c, TOKEN_SCAN_EXPRESSION);
  const scan = typeof scanRaw === 'string' ? JSON.parse(scanRaw) : scanRaw;
  const overlay = ALPHA_VARIFY(buildTokenOverlayCss(scan.rows || []));
  await evaluate(c, setStyleExpr(TOKEN_OVERLAY_STYLE_ID, overlay));
  log.info(`token overlay ✓（${(scan.rows || []).length} 个面 token，${(overlay.length / 1024).toFixed(0)} KB）`);

  // 4) 硬编码中性面中立化
  const hardRaw = await evaluate(c, HARDCODED_SURFACE_SCAN_EXPRESSION);
  const hard = typeof hardRaw === 'string' ? JSON.parse(hardRaw) : hardRaw;
  const hardCss = ALPHA_VARIFY(buildHardcodedSurfaceCss(hard.selectors || []));
  if (hardCss) await evaluate(c, setStyleExpr(HARDCODED_STYLE_ID, hardCss));
  log.info(`hardcoded 中立化 ✓（${(hard.selectors || []).length} 个面，跳过饱和 ${hard.skippedSaturated ?? 0}）`);

  // 4.6) 产物面板还原层：半透明体系只作用于外壳，产物阅读面（.sidebar-next）
  //      恢复原版 token（含语法高亮色）+ 中立化背景改回实心——否则面板内
  //      高亮被 color-mix 污染（用户实测"高亮全错"）、视频透光造成频闪。
  const restParts = [];
  const lTok = [], dTok = [];
  for (const row of (scan.rows || [])) {
    if (!row.token || !row.token.startsWith('--')) continue;
    if (row.lightValue) lTok.push(row.token + ':' + row.lightValue + ' !important;');
    if (row.darkValue) dTok.push(row.token + ':' + row.darkValue + ' !important;');
  }
  if (lTok.length) restParts.push('html.light .sidebar-next,html.cb-light .sidebar-next{' + lTok.join('') + '}');
  if (dTok.length) restParts.push('html.dark .sidebar-next,html.cb-dark .sidebar-next{' + dTok.join('') + '}');
  for (const sel of (hard.selectors || [])) {
    if (/^html|^[^\s.#[a-z]/i.test(sel)) continue;
    restParts.push('.sidebar-next ' + sel + '{background-color:var(--bc-panel-solid) !important}');
  }
  if (restParts.length) {
    const rest =
      'html:root{--bc-panel-solid-dark:rgb(31,31,31);--bc-panel-solid-light:rgb(252,252,252)}' +
      'html.dark .sidebar-next,html.cb-dark .sidebar-next{--bc-panel-solid:rgb(31,31,31)}' +
      'html.light .sidebar-next,html.cb-light .sidebar-next{--bc-panel-solid:rgb(252,252,252)}' +
      restParts.join('');
    await evaluate(c, setStyleExpr('beauticode-restore-panel', rest));
    log.info('产物面板还原层 ✓（' + (scan.rows || []).length + ' token 回原版，' + (hard.selectors || []).length + ' 面改实心）');
  }

  // 4.5) 沉降幕样式常驻：面板打开（守护触发）与文件卡片点击（页面内触发）共用
  await evaluate(c, "(function(){var s=document.getElementById('beauticode-panel-settle');if(!s){s=document.createElement('style');s.id='beauticode-panel-settle';s.textContent='.sidebar-next{transition:opacity .25s ease}html[data-bc-panel-settling] .sidebar-next{opacity:0 !important}';document.head.appendChild(s);}})()");

  // 5) 样式看门狗：**WorkBuddy 下停用**。
  //    我们的覆盖层/契约规则全部带 !important，顺序无关；而 WorkBuddy 宿主自己有
  //    一个 keeper（cb-font-size-override 重排器）。两个 keeper 互相"把自己钉到
  //    head 末尾"= 16Hz 的样式重排乒乓（实测 2 秒 66 次变更）→ 预览文字高亮频闪。
  //    停掉我方的，并叫停页面里已装的实例。
  await evaluate(c, "window.__bcKeepStylesLast && window.__bcKeepStylesLast.stop && window.__bcKeepStylesLast.stop(); 'keeper-stopped'");

  // 6) UI is normally mounted before this full scan (see session()). Keep a
  // self-healing fallback for target remounts and older callers.
  const ui = options.injectUi === false ? 'already-mounted' : await injectBackgroundUi(c);

  let diskBeforeRestore = null;
  try { diskBeforeRestore = readPersistState(STATE_FILE); }
  catch {
    delete c.acceptedPersistState;
    log.warn('state-preserved');
    await evaluate(c, 'window.__bcStateReadOnly?.()');
    return { theme, tokens: (scan.rows || []).length, ui };
  }
  await core.reconcilePendingOnlineInstalls({
    dataDir: DATA_DIR,
    activeWallpaper: diskBeforeRestore?.wallpaper ?? null,
    knownThemePaths: Array.isArray(diskBeforeRestore?.themes) ? diskBeforeRestore.themes.map((t) => t?.path).filter(Boolean) : [],
    stateReadable: true,
  }).catch(() => {});
  let liveBeforeRestore = null;
  try {
    const raw = await evaluate(c, 'window.__bcPersistGet ? window.__bcPersistGet() : null');
    liveBeforeRestore = raw ? JSON.parse(raw) : null;
  } catch { /* treat unreadable live state as blank */ }

  // 7) 默认壁纸：仅在没有显式清除、没有保存媒体且舞台没有媒体时铺上。
  //    用户自己导入的 blob:/file:/用户路径不受影响；「清除背景」后也不会被顶回
  //    （本步只在 applyAll 时跑一次，清除后 entry 仍在、不触发重放）。
  if (fs.existsSync(DEFAULT_WALLPAPER) && shouldApplyDefaultWallpaper({
    cleared: Boolean(diskBeforeRestore?.cleared || liveBeforeRestore?.cleared),
    wallpaper: diskBeforeRestore?.wallpaper || liveBeforeRestore?.wallpaper || null,
    hasMedia: false,
  })) {
    const wp = await evaluate(c, `(function(){
var wp = ${JSON.stringify(DEFAULT_WALLPAPER)};
var url = 'file://' + encodeURI(wp.charAt(0) === '/' ? wp : '/' + wp).replace(/#/g, '%23');
var stage = document.getElementById('beauticode-bg-stage');
if (!stage) return 'no-stage';
var existingDefault = stage.querySelector('img[data-bc-injected="beauticode"]');
if (existingDefault && existingDefault.src === url) existingDefault.__bcWallpaper = wp;
var bgImg = stage.style.backgroundImage;
// 简写 background:#101114 展开后 backgroundImage 会是 "initial"（真值！）——
// 只排除 'none' 会误判"有媒体"→ 默认壁纸永远不铺、重启后死黑（实测踩过）
var hasMedia = (bgImg && bgImg !== 'none' && bgImg !== 'initial' && bgImg !== 'unset')
  || stage.querySelector('video,img');
if (hasMedia) return 'has-media';
// 用 <img class=bc-media> 而非 background-image —— 磨砂滑杆只作用于媒体元素，
// 默认壁纸若是 background-image，磨砂对它就无物可糊（实测踩过）。
var img = document.createElement('img');
img.className = 'bc-media';
img.setAttribute('data-bc-injected', 'beauticode');
img.__bcWallpaper = wp;
img.src = url;
stage.appendChild(img);
return 'default-applied';
})()`);
    if (wp === 'default-applied') log.info('默认壁纸 ✓（舞台原本无媒体）');
    else log.debug('默认壁纸：' + wp);
  }

  // 8) 记忆恢复：有 state.json 就把壁纸 + 三滑杆恢复到上次退出时的样子
  //    （state.wallpaper=null 且 cleared=true = 用户上次主动清除 → 连默认壁纸也撤掉）
  if (diskBeforeRestore && isBlankPersistState(liveBeforeRestore)) {
    try {
      const st = diskBeforeRestore;
      delete c.acceptedPersistState;
      const accepted = await evaluate(c, 'window.__bcRestoreState && window.__bcRestoreState(' + JSON.stringify(st) + ')');
      if (accepted !== true) throw new Error('state-restore-rejected');
      c.acceptedPersistState = JSON.stringify(st);
      log.info(st.cleared ? 'state-restored-cleared' : 'state-restored-media');
    } catch (e) { log.warn('state-restore-error', safeErrorCode(e)); }
  } else if (!diskBeforeRestore || (liveBeforeRestore &&
      JSON.stringify(liveBeforeRestore.themes ?? []) === JSON.stringify(diskBeforeRestore.themes ?? []))) {
    c.acceptedPersistState ??= JSON.stringify(diskBeforeRestore);
  }
  return { theme, tokens: (scan.rows || []).length, ui };
}

// ── 清理（注入节点 + 我们的三块样式） ─────────────────────────────────
async function cleanupAll(c) {
  try {
    await evaluate(c, BACKGROUND_BAR_CLEANUP);
    await evaluate(c, "document.getElementById('beauticode-star-invitation')?.remove()");
    // The restore layer and panel-settle style are injected outside APPLY_IDS.
    for (const id of [...APPLY_IDS, 'beauticode-restore-panel', 'beauticode-panel-settle']) {
      await evaluate(c, `(function(){var el=document.getElementById(${JSON.stringify(id)});if(el)el.remove();return 'removed:'+${JSON.stringify(id)};})()`);
    }
    log.info('清理完成');
  } catch (e) { log.warn('cleanup-error', safeErrorCode(e)); }
}

// ── 守护轮询：entry 丢失 / 主题切换 → 重新应用 ────────────────────────
function parsePersistState(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 256 * 1024) throw new Error('背景状态缺失或过大。');
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.themes != null && (!Array.isArray(value.themes) || value.themes.length > 200))) {
    throw new Error('背景状态格式无效。');
  }
  // The renderer cannot round-trip an unrecognised row. Block the entire
  // write, including settings-only updates, rather than dropping that row.
  if (value.themes?.some(item => !item || typeof item.path !== 'string' || !item.path.trim() ||
    (item.type != null && item.type !== 'image' && item.type !== 'video'))) {
    throw new Error('背景主题记录不完整。');
  }
  return value;
}

function readPersistState(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('旧配置无法安全读取。');
  return parsePersistState(fs.readFileSync(file, 'utf8'));
}

function writePersistState(file, raw, page) {
  const next = parsePersistState(raw);
  // An older renderer can still send its truncated view. Validate the source
  // again at the write boundary before replacing the only on-disk copy.
  const checkAccepted = () => {
    let current;
    try { current = readPersistState(file); }
    catch (error) {
      if (page) delete page.acceptedPersistState;
      throw error;
    }
    if (page && page.acceptedPersistState !== JSON.stringify(current)) {
      delete page.acceptedPersistState;
      throw Object.assign(new Error('配置已变化，请重新载入页面后保存。'), {code: 'BEAUTICODE_STATE_PRESERVED'});
    }
  };
  checkAccepted();
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  const handle = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(handle, raw);
      fs.fsyncSync(handle);
    } finally { fs.closeSync(handle); }
    checkAccepted();
    fs.renameSync(tmp, file);
    if (page) page.acceptedPersistState = JSON.stringify(next);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function startWatcher(c, state) {
  let inflight = false;
  const mediaProbe = core.buildMediaHealthProbe(A.BACKDROP_SELECTORS);
  const tick = async () => {
    if (inflight) return; inflight = true;
    try {
      const v = JSON.parse(await evaluate(c, `JSON.stringify({
        ...${mediaProbe},
        entry: !!document.getElementById(${JSON.stringify(BACKGROUND_BAR_STYLE_ID + '-entry')}),
        style: !!document.getElementById(${JSON.stringify(BACKGROUND_BAR_STYLE_ID + '-style')}),
        stage: !!document.getElementById('beauticode-bg-stage'),
        nav: !!document.querySelector('.conversation-list-tabs'),
        theme: document.documentElement.className,
        panel: !!document.querySelector('.sidebar-next'),
        persist: window.__bcPersistGet ? window.__bcPersistGet() : null
      })`));
      const fpTheme = String(v.theme || '');
      const compatibility = !v.nav ? 'host-ui-updated' : !v.entry ? 'entry-missing' : !v.style || !v.stage ? 'partial-injection' : core.mediaHealthState(v);
      if (compatibility !== state.lastCompatibilityFp) {
        state.lastCompatibilityFp = compatibility;
        if (compatibility === 'presentation-unverified' || compatibility === 'no-background') log.info(`实时诊断：WorkBuddy ${compatibility}`);
        else log.warn(`实时诊断：WorkBuddy ${compatibility}`);
      }
      if (v.nav && (!v.entry || !v.style || !v.stage)) {
        log.debug('WorkBuddy 背景 DOM 缺失，尝试幂等恢复');
        await injectBackgroundUi(c);
        await updateGalleryConfig(c);
        await applyAll(c, { injectUi: false });
      } else if (state.lastThemeFp && fpTheme !== state.lastThemeFp) {
        log.info('主题切换 → 重扫 token 覆盖层');
        await applyAll(c);
      }
      state.lastThemeFp = fpTheme;
      // 产物面板开合检测：打开瞬间宿主注入样式潮会引发 ~16Hz 高亮翻转（频闪），
      // 沉降幕先把面板淡出 1.5s（让注入潮在幕后结束），再淡入已稳定的内容。
      const panelOpen = !!v.panel;
      if (panelOpen && !state.panelOpen) {
        log.info('产物面板打开 → 沉降幕 1.5s（压住进入期频闪）');
        await evaluate(c, "(function(){var s=document.getElementById('beauticode-panel-settle');if(!s){s=document.createElement('style');s.id='beauticode-panel-settle';s.textContent='.sidebar-next{transition:opacity .25s ease}html[data-bc-panel-settling] .sidebar-next{opacity:0 !important}';document.head.appendChild(s);}})()");
        await evaluate(c, "document.documentElement.setAttribute('data-bc-panel-settling','1')");
        setTimeout(function () {
          evaluate(c, "document.documentElement.removeAttribute('data-bc-panel-settling')")
            .catch(function (e) { log.debug('settling-overlay-error', safeErrorCode(e)); });
        }, 1500);
      }
      state.panelOpen = panelOpen;
      // ── 记忆调和：每 tick 核对（幂等）——React 重挂/SPA 导航随时可能把舞台打回默认 ──
      let blankLive = true;
      try {
        const live = v.persist ? JSON.parse(v.persist) : null;
        blankLive = isBlankPersistState(live);
      } catch { blankLive = true; }
      let disk = null;
      try { disk = readPersistState(STATE_FILE); }
      catch {
        if (!state.preserveDisk) log.warn('state-preserved');
        delete c.acceptedPersistState;
        state.preserveDisk = true;
        await evaluate(c, 'window.__bcStateReadOnly?.()');
        return;
      }
      if (c.acceptedPersistState !== JSON.stringify(disk)) {
        // Never retry a stale settings sample after the user repairs the file.
        // Resume only after this page accepts the recovered library.
        delete c.acceptedPersistState;
        const ok = disk && await evaluate(c, 'window.__bcRestoreState?.(' + JSON.stringify(disk) + ')');
        if (ok === true) {
          c.acceptedPersistState = JSON.stringify(disk);
          state.lastPersist = null;
        } else {
          await evaluate(c, 'window.__bcStateReadOnly?.()');
        }
        return;
      }
      state.preserveDisk = false;
      const hasArchive = !!(disk && (disk.wallpaper || disk.cleared));

      if (hasArchive && disk.wallpaper && blankLive) {
        // 纯兜底：只在页面【真空白】（全 null 且无 blob 标记 = 刚重装/刚刷新）时
        // 恢复存档。非空白 = 用户的当前状态（拖动的滑杆、导入的 blob），绝不碰——
        // 每 tick 无条件 restore 会把用户刚拖的滑杆拽回存档值、把 blob 媒体顶掉
        //（实测：面板参数"隔一会儿变一下"的真凶）
        try {
          await evaluate(c, 'window.__bcRestoreState && window.__bcRestoreState(' + JSON.stringify(disk) + ')');
        } catch (e) { log.debug('state-reconcile-error', safeErrorCode(e)); }
      } else if (hasArchive && disk.cleared && blankLive) {
        // 清除态 + 页面空白（刚重装）→ 恢复清除态（撤掉默认壁纸）
        await evaluate(c, 'window.__bcRestoreState && window.__bcRestoreState(' + JSON.stringify(disk) + ')');
        log.info('记忆调和 ✓（清除态恢复）');
      }

      // 状态写盘：仅在页面状态真实变化（非空白样本）时覆盖存档
      // （空白样本 = 刚重装/刚刷新的初始态，覆盖会把已存壁纸冲掉——实测踩过）
      if (v.persist && v.persist !== state.lastPersist) {
        if (!blankLive) {
          fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
          writePersistState(STATE_FILE, v.persist, c);
          log.info('state-saved');
          if (pendingNameDiagnostic) {
            const pending = pendingNameDiagnostic;
            pendingNameDiagnostic = null;
            try {
              const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
              if (saved.wallpaper === pending.file && Date.now() - pending.at < 10_000) {
                const name = saved.themes?.find(t => t.id === saved.activeThemeId)?.name ?? null;
                const check = compareThemeNameStages({ catalog: pending.catalog, renderer: pending.renderer, persisted: name }, themeNameKey);
                log.info('theme-name-boundary', JSON.stringify(check));
              }
            } catch { log.warn('theme-name-boundary unavailable'); }
          }
        }
        state.lastPersist = v.persist;
      }
    } catch (e) { log.debug('watcher-error', safeErrorCode(e)); }
    finally { inflight = false; }
  };
  return setInterval(tick, 1500);
}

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
      const wantControlCenter = await evaluate(c, 'window.__bcControlCenterRequest || 0');
      if (wantControlCenter) {
        await evaluate(c, 'window.__bcControlCenterRequest = 0; window.BeauticodeControlCenter?.open?.({ tab: "library" });');
      }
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
  const targets = await fetchTargets(PORT);
  const page = pickWorkBuddyTarget(targets);
  if (!page) throw new Error('no WorkBuddy renderer page target');
  const wsUrl = assertLoopbackDebuggerUrl(page.webSocketDebuggerUrl, PORT);
  log.info('target-connected');
  const c = await openWs(wsUrl);

  if (args.clean) { await cleanupAll(c); c.close(); process.exit(0); }

  const state = { lastThemeFp: '', panelOpen: false, lastCompatibilityFp: '' };
  galleryConn = c;
  const galleryReady = startGalleryServer(async (selection) => {
    const hasHook = await evaluate(c, 'typeof window.__bcApplyBackgroundPath === "function"', 5000).catch(() => false);
    if (selection.signal?.aborted) {
      throw core.markNotCommittedError(new Error('皮肤安装已取消。'));
    }
    if (!hasHook) {
      throw core.markNotCommittedError(new Error('WorkBuddy 背景入口未就绪。'));
    }
    const applied = await evaluate(
      c,
      'window.__bcApplyBackgroundPath(' +
        JSON.stringify(selection.file) +
        ',' +
        JSON.stringify({
          themeName: selection.name,
          provenance: selection.provenance,
          ...(selection.requestId ? { requestId: selection.requestId } : {}),
        }) +
        ')',
      35_000,
    );
    if (applied !== true) throw core.markNotCommittedError(new Error('WorkBuddy 背景入口未就绪。'));
  });
  // Mount the entry as soon as the target is usable. Catalog listener setup
  // and the expensive token/surface scans continue in parallel; a late port
  // choice is pushed into the already-mounted entry below.
  if (!args.once) {
    await enableBackgroundSwitchReceipt(c);
    await enableControlCenter(c);
  }
  await injectBackgroundUi(c);
  void galleryReady.then(() => updateGalleryConfig(c));
  await applyAll(c, { injectUi: false });

  if (args.once) { c.close(); process.exit(0); }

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
    c.ws.addEventListener('close', () => reject(Object.assign(new Error('ws-closed'), { code: 'WS_CLOSED' })));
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
  try { galleryServer?.close(); } catch {}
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
