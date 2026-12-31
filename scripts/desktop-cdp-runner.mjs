#!/usr/bin/env node

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');



function parseArgs(argv) {
  const out = { host: '', once: false, clean: false, verbose: false, watchdog: false, noRepair: false, pidFile: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host') out.host = String(argv[++i] || '').toLowerCase();
    else if (arg.startsWith('--host=')) out.host = arg.slice(7).toLowerCase();
    else if (arg === '--once') out.once = true;
    else if (arg === '--clean') out.clean = true;
    else if (arg === '--verbose' || arg === '-v') out.verbose = true;
    else if (arg === '--watchdog') out.watchdog = true;
    else if (arg === '--no-repair') out.noRepair = true;
    else if (arg === '--pid-file') out.pidFile = String(argv[++i] || '');
  }
  if (out.host !== 'cursor' && out.host !== 'doubao' && out.host !== 'doubaowork') {
    throw new Error('用法：node desktop-cdp-runner.mjs --host cursor|doubao|doubaowork [--once|--clean|--watchdog|--no-repair]');
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.watchdog && (args.once || args.clean)) {
  throw new Error('--watchdog 不能与 --once 或 --clean 同时使用。');
}

if (args.watchdog) {
  if (args.pidFile) {
    fs.mkdirSync(path.dirname(args.pidFile), { recursive: true });
    fs.writeFileSync(args.pidFile, JSON.stringify({
      schema: 'beauticode.desktop-runner/v1',
      pid: process.pid,
      startedAtMs: Date.now(),
      image: process.execPath,
      host: args.host,
      runner: fileURLToPath(import.meta.url),
      pidFile: path.resolve(args.pidFile),
    }) + '\n', 'utf8');
  }
  const childArgs = process.argv.slice(2).filter((arg) => arg !== '--watchdog');
  const stopSignals = new Set(['SIGINT', 'SIGTERM']);
  let stopping = false;
  let child = null;
  let delay = 1000;
  const start = () => {
    if (stopping) return;
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...childArgs], {
      stdio: 'inherit', windowsHide: true,
    });
    let ended = false;
    const startedAt = Date.now();
    const restart = () => {
      if (ended) return;
      ended = true;
      child = null;
      if (!stopping) {
        delay = Date.now() - startedAt > 30_000 ? 1000 : Math.min(30_000, delay * 2);
        setTimeout(start, delay);
      }
    };
    child.once('exit', restart);
    child.once('error', restart);
  };
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  for (const signal of stopSignals) process.once(signal, () => {
    stopping = true;
    child?.kill();
    finish();
  });
  start();
  await finished;
  if (args.pidFile) { try { fs.unlinkSync(args.pidFile); } catch {} }
  process.exit(0);
}

async function loadModule(packageName, fallback) {
  try { return await import(packageName); } catch { return await import(fallback); }
}

const shared = await loadModule('@beauticode/adapter-desktop-cdp', '../packages/adapter-desktop-cdp/dist/index.js');
const core = await loadModule('@beauticode/core', '../packages/core/dist/index.js');
const adapter = args.host === 'cursor'
  ? await loadModule('@beauticode/adapter-cursor', '../packages/adapter-cursor/dist/index.js')
  : args.host === 'doubaowork'
    ? await loadModule('@beauticode/adapter-doubaowork', '../packages/adapter-doubaowork/dist/index.js')
    : await loadModule('@beauticode/adapter-doubao', '../packages/adapter-doubao/dist/index.js');
const spec = args.host === 'cursor' ? adapter.CURSOR_CDP_SPEC
  : args.host === 'doubaowork' ? adapter.DOUBAOWORK_CDP_SPEC
  : adapter.DOUBAO_CDP_SPEC;
const buildInjection = args.host === 'cursor' ? adapter.buildCursorBackgroundInjection
  : args.host === 'doubaowork' ? adapter.buildDoubaoWorkBackgroundInjection
  : adapter.buildDoubaoBackgroundInjection;
const buildCleanup = args.host === 'cursor' ? adapter.buildCursorBackgroundCleanup
  : args.host === 'doubaowork' ? adapter.buildDoubaoWorkBackgroundCleanup
  : adapter.buildDoubaoBackgroundCleanup;

const ts = () => new Date().toISOString().slice(11, 23);
const log = {
  info: (...parts) => process.stderr.write(`[${ts()}] [${args.host}] ${parts.join(' ')}\n`),
  warn: (...parts) => process.stderr.write(`[${ts()}] [${args.host}:warn] ${parts.join(' ')}\n`),
  debug: (...parts) => { if (args.verbose) process.stderr.write(`[${ts()}] [${args.host}:debug] ${parts.join(' ')}\n`); },
};

// Keep in sync with portable-runtime.mjs beautiCodeLocalRoot(): Linux shares core's XDG data root.
const dataRoot = process.platform === 'linux'
  ? path.join(process.env.LOCALAPPDATA || (process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share')), 'beautiCode', 'hosts', args.host)
  : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'beauticode', 'hosts', args.host);
const stateFile = path.join(dataRoot, 'state.json');
const runnerLog = path.join(dataRoot, 'runner.log');
fs.mkdirSync(dataRoot, { recursive: true });
function writeRunnerLog(line) {
  process.stderr.write(line);
  try {
    if (fs.existsSync(runnerLog) && fs.statSync(runnerLog).size > 1_048_576) fs.renameSync(runnerLog, `${runnerLog}.previous`);
    fs.appendFileSync(runnerLog, line);
  } catch { /* A locked log must not stop injection. */ }
}
log.info = (...parts) => writeRunnerLog(`[${ts()}] [${args.host}] ${parts.join(' ')}\n`);
log.warn = (...parts) => writeRunnerLog(`[${ts()}] [${args.host}:warn] ${parts.join(' ')}\n`);

function parsePersistState(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 256 * 1024) throw new Error('背景状态缺失或过大。');
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.themes != null && (!Array.isArray(value.themes) || value.themes.length > 200))) {
    throw new Error('背景状态格式无效。');
  }
  // The renderer cannot round-trip an unrecognised row. Block the entire
  // write, including settings-only updates, rather than dropping that row.
  if (value.themes?.some(item => !item || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' ||
    typeof item.path !== 'string' || !item.path.trim() ||
    (item.type !== 'image' && item.type !== 'video' && !(item.type === 'scene' && args.host === 'doubaowork')))) {
    throw new Error('背景主题记录不完整。');
  }
  return value;
}

function readPersistState(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Object.assign(new Error('旧配置无法安全读取。'), { code: 'BEAUTICODE_STATE_PRESERVED', cause: error });
  }
  if (!stat.isFile() || stat.size > 256 * 1024) {
    throw Object.assign(new Error('旧配置无法安全读取。'), { code: 'BEAUTICODE_STATE_PRESERVED' });
  }
  try {
    return parsePersistState(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw Object.assign(new Error('旧配置无法安全读取。'), { code: 'BEAUTICODE_STATE_PRESERVED', cause: error });
  }
}

function writePersistState(file, raw, page) {
  const next = parsePersistState(raw);
  // Preserve oversized, >200-theme, or corrupt on-disk state.json rather than
  // replacing the only copy with a smaller live snapshot.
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
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(handle, raw, 'utf8');
    fs.fsyncSync(handle);
  } catch (error) {
    try { fs.closeSync(handle); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
  fs.closeSync(handle);
  try {
    checkAccepted();
    fs.renameSync(tmp, file);
    if (page) page.acceptedPersistState = JSON.stringify(next);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function openWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    let opened = false;
    let settled = false;
    const pending = new Map();
    const handlers = [];
    const rejectPending = (error) => {
      for (const [requestId, task] of pending) {
        pending.delete(requestId);
        clearTimeout(task.timer);
        task.rej(error);
      }
    };
    const fail = (error) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      rejectPending(failure);
      if (!settled) {
        settled = true;
        reject(failure);
      }
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      if (!opened || ws.readyState !== 1) {
        rej(new Error('CDP WebSocket is not open.'));
        return;
      }
      const requestId = ++id;
      pending.set(requestId, { res, rej });
      const timer = setTimeout(() => {
        const task = pending.get(requestId);
        if (!task) return;
        pending.delete(requestId);
        task.rej(new Error(`CDP request timed out: ${method}`));
      }, 10_000);
      pending.get(requestId).timer = timer;
      try {
        ws.send(JSON.stringify({ id: requestId, method, params }));
      } catch (error) {
        pending.delete(requestId);
        clearTimeout(timer);
        rej(error);
      }
    });
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id && pending.has(message.id)) {
        const task = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(task.timer);
        message.error ? task.rej(new Error(message.error.message || 'CDP error')) : task.res(message.result);
      } else if (message.method) {
        for (const handler of handlers) handler(message);
      }
    });
    ws.addEventListener('open', () => {
      opened = true;
      settled = true;
      resolve({
        ws, send,
        onEvent: (handler) => handlers.push(handler),
        close: () => ws.close(),
      });
    });
    ws.addEventListener('error', (event) => {
      fail(new Error(`CDP WebSocket connection failed${event?.message ? `: ${event.message}` : '.'}`));
    });
    ws.addEventListener('close', () => {
      opened = false;
      fail(new Error('CDP WebSocket disconnected.'));
    });
  });
}

async function evaluate(connection, expression) {
  const reply = await connection.send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  });
  if (reply.exceptionDetails) {
    throw new Error((reply.exceptionDetails.exception?.description || reply.exceptionDetails.text || 'page exception').slice(0, 240));
  }
  return reply.result?.value;
}

async function enableStarInvitation(connection) {
  const binding = core.STAR_BROWSER_BINDING;
  await connection.send('Runtime.addBinding', { name: binding });
  let grant;

  async function openProject({ payload, executionContextId }) {
    if (payload !== '' || !Number.isInteger(executionContextId) || !grant || grant.pending) return;
    const offer = grant;
    offer.pending = true;
    try {
      const context = await connection.send('Runtime.evaluate', {
        expression: "window === window.top && !!document.getElementById('beauticode-star-invitation') && typeof window.__beauticodeStarBrowserResult === 'function'",
        contextId: executionContextId, returnByValue: true,
      });
      if (context.result?.value !== true || grant !== offer) return;
      let opened = false;
      try {
        await core.openStarProjectInDefaultBrowser();
        opened = true;
        grant = undefined;
      } catch {
        log.debug('系统默认浏览器启动失败。');
      }
      await connection.send('Runtime.evaluate', {
        expression: `window.__beauticodeStarBrowserResult?.(${opened})`,
        contextId: executionContextId,
      });
    } finally {
      offer.pending = false;
    }
  }

  connection.onEvent((message) => {
    if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== binding) return;
    void openProject(message.params).catch(() => log.debug('GitHub Star 操作回传失败。'));
  });

  return async () => {
    const offer = { pending: false };
    grant = offer;
    try {
      await evaluate(connection, core.buildStarInvitationExpression('binding'));
    } catch (error) {
      if (grant === offer) grant = undefined;
      throw error;
    }
  };
}

/** Linux: zenity first, kdialog as the KDE fallback (same order as the WorkBuddy runner). */
function pickFileLinux() {
  const title = '选择背景图片或视频';
  // Only what core media validation accepts (IMAGE_EXTENSIONS / VIDEO_EXTENSIONS).
  const filter = [...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].flatMap(ext => ['*'+ext, '*'+ext.toUpperCase()]).join(' ');
  return new Promise((resolve, reject) => execFile(
    'zenity', ['--file-selection', '--title', title, '--file-filter', `媒体 | ${filter}`],
    { maxBuffer: 1024 * 1024 },
    (error, stdout) => {
      if (!error) return resolve(String(stdout).trim());
      if (error.code !== 'ENOENT') return resolve('');
      execFile('kdialog', ['--getopenfilename', os.homedir(), filter, '--title', title], { maxBuffer: 1024 * 1024 },
        (fallbackError, fallbackOut) => fallbackError ? reject(fallbackError) : resolve(String(fallbackOut).trim()));
    },
  ));
}

async function pickFileNative() {
  if (process.platform === 'linux') return pickFileLinux();
  if (process.platform !== 'win32') throw new Error('本轮仅支持 Windows 与 Linux 原生文件选择器。');
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$OutputEncoding=New-Object System.Text.UTF8Encoding($false)",
    '[Console]::OutputEncoding=$OutputEncoding',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner=New-Object System.Windows.Forms.Form',
    "$owner.Text='beautiCode 文件选择器'",
    '$owner.FormBorderStyle=[System.Windows.Forms.FormBorderStyle]::FixedToolWindow',
    '$owner.ShowInTaskbar=$false',
    '$owner.StartPosition=[System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.Size=[System.Drawing.Size]::new(1,1)',
    '$owner.Opacity=0.01',
    '$owner.TopMost=$true',
    '$dialog=New-Object System.Windows.Forms.OpenFileDialog',
    `$dialog.Filter='媒体|${[...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].map(ext => '*' + ext).join(';')}${args.host === 'doubaowork' ? '|Wallpaper Engine 项目|project.json' : ''}'`,
    '$dialog.Multiselect=$false', '$dialog.CheckFileExists=$true', '$dialog.RestoreDirectory=$true',
    "$dialog.Title='选择背景图片或视频'",
    'try{[void]$owner.Show();[void]$owner.Activate();[void]$owner.BringToFront();[System.Windows.Forms.Application]::DoEvents();$result=$dialog.ShowDialog($owner);if($result -eq [System.Windows.Forms.DialogResult]::OK){[Console]::WriteLine($dialog.FileName)}}finally{$dialog.Dispose();$owner.Close();$owner.Dispose()}',
  ].join(';');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return await new Promise((resolve, reject) => execFile(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, maxBuffer: 1024 * 1024 },
    (error, stdout) => error ? reject(error) : resolve(String(stdout).trim()),
  ));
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

async function validateMedia(file) {
  const logical = path.resolve(String(file || ''));
  const ext = path.extname(logical).toLowerCase();
  if (![...core.IMAGE_EXTENSIONS, ...core.VIDEO_EXTENSIONS].includes(ext)) throw new Error('不支持的媒体格式。');
  const first = assertStableMedia(logical);
  // The shared validator performs magic/container checks and walks every path
  // segment for symlinks/reparse points. Keep the identity check here as well:
  // the renderer receives a path, so it must not race a replacement file.
  const checked = core.isVideoExtension(ext)
    ? await core.validateVideoFile(first.path, { mode: 'fast' })
    : await core.validateImageFile(first.path, { mode: 'fast' });
  const stable = assertStableMedia(checked.filePath, first.identity);
  return { path: stable.path, identity: stable.identity };
}

async function setFileInput(connection, file, meta, project = null, expectedRequestId = null, signal = null) {
  let dispatched = false;
  try {
    if (!project && args.host === 'doubaowork' && typeof file === 'string' &&
        path.basename(file).toLowerCase() === 'project.json') {
      project = await core.resolveWallpaperProject(file);
    }
    const checked = await validateMedia(project?.mediaPath ?? file);
    const resolved = checked.path;
    assertStableMedia(resolved, checked.identity);
    const requestId = meta.requestId || `runner-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const prepared = {
      ...meta, path: resolved, themePath: project?.projectPath ?? resolved, themeType: project?.type,
      suggestedName: project?.title, requestId,
    };
    await connection.send('DOM.enable');
    const document = await connection.send('DOM.getDocument', { depth: 1 });
    const selector = `#beauticode-${args.host}-background-panel [data-id="fileInput"]`;
    const query = await connection.send('DOM.querySelector', {
      nodeId: document.root.nodeId, selector,
    });
    const nodeId = query.nodeId || query.result?.nodeId;
    if (!nodeId) throw new Error('找不到背景文件输入框。');
    const accepted = await evaluate(connection, `window.__bcDesktopPrepareFile(${JSON.stringify(prepared)},${JSON.stringify(expectedRequestId)})`);
    if (!accepted) return;
    assertStableMedia(resolved, checked.identity);
    if (signal?.aborted) throw new Error('操作已取消。');
    // DOM.setFileInputFiles can already trigger a trusted change event, so mark dispatched first.
    dispatched = true;
    await connection.send('DOM.setFileInputFiles', { files: [resolved], nodeId });
    assertStableMedia(resolved, checked.identity);
    if (signal?.aborted) throw new Error('操作已取消。');
    await evaluate(connection, `document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new Event('change',{bubbles:true}))`);
    if (meta.mode !== 'import') {
      const pollTimeoutMs = Number.isFinite(meta.pollTimeoutMs) && meta.pollTimeoutMs > 0 ? meta.pollTimeoutMs : 35_000;
      const deadline = Date.now() + pollTimeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error('等待背景媒体加载或主题保存已中止。');
        const result = await evaluate(connection, `(() => { const results=window.__bcDesktopApplyResult; const result=results&&results[${JSON.stringify(requestId)}]; if(result)delete results[${JSON.stringify(requestId)}]; return result; })()`);
        if (result?.status === 'ok') return result;
        if (result?.status === 'error') {
          throw core.markNotCommittedError(new Error(result.error || '背景媒体加载失败。'));
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('等待背景媒体加载或主题保存超时。');
    }
  } catch (error) {
    if (!dispatched) {
      throw core.markNotCommittedError(error);
    }
    throw error;
  }
}

function openExternal(url) {
  if (process.platform === 'linux') {
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.once('error', () => {});
    child.unref();
    return;
  }
  if (process.platform !== 'win32') return;
  const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
}

const galleryToken = crypto.randomBytes(20).toString('hex');
const skinRegistry = new Map();
const enqueueGalleryApply = core.createSerialTaskQueue();
let galleryPort = null;
let galleryServer = null;
let activeConnection = null;

function installOnlineSkinDesktop(skinId, { connection = activeConnection, signal } = {}) {
  const isCurrent = () => Boolean(
    connection &&
    connection === activeConnection &&
    (!connection.ws || connection.ws.readyState === WebSocket.OPEN),
  );
  return enqueueGalleryApply(async () => {
    if (!isCurrent()) {
      return { ok: false, error: `${spec.displayName} 守护尚未连接。` };
    }
    let canConfirmFromDisk = false;
    const diskPath = path.join(dataRoot, 'state.json');
    const readWallpaper = () => {
      try {
        const info = fs.lstatSync(diskPath);
        if (!info.isFile() || info.size > 256 * 1024) return undefined;
        const state = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
        if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;
        return state.wallpaper == null ? null : typeof state.wallpaper === 'string'
          ? path.resolve(state.wallpaper).toLowerCase() : undefined;
      } catch (err) {
        return err.code === 'ENOENT' ? null : undefined;
      }
    };
    const res = await core.installApprovedSkinToStateHost({
      versionedTarget: true,
      skinId,
      dataDir: dataRoot,
      hostLabel: spec.displayName,
      cachedSkin: skinRegistry.get(skinId) || null,
      signal,
      stallTimeoutMs: 60_000,
      applyTimeoutMs: 30_000,
      isCurrent,
      apply: async ({ file, name, provenance, requestId, signal: applySignal }) => {
        const previous = readWallpaper();
        canConfirmFromDisk = previous !== undefined && previous !== path.resolve(file).toLowerCase();
        await setFileInput(connection, file, {
          mode: 'gallery',
          name,
          save: true,
          provenance,
          requestId,
          pollTimeoutMs: 35_000,
        }, null, null, applySignal);
      },
      verifyApplied: async ({ file, requestId }) => {
        if (isCurrent()) {
          try {
            const state = await evaluate(
              connection,
              `window.__bcDesktopCancelApply ? window.__bcDesktopCancelApply(${JSON.stringify(requestId)}) : null`,
            );
            if (state?.status === 'committed') return 'committed';
            if (state?.status === 'cancelled-not-committed' || state?.status === 'failed-not-committed') {
              return 'not-committed';
            }
          } catch {}
        }
        if (canConfirmFromDisk && readWallpaper() === path.resolve(file).toLowerCase()) return 'committed';
        return 'unknown';
      },
    });
    skinRegistry.set(res.skin.id, res.skin);
    const saved = await connection.confirmGallerySave?.(res.file).catch(() => false) ?? false;
    return { ok: true, applied: true, saved, saveStatus: saved ? 'saved' : 'unconfirmed',
      message: saved ? res.message : res.message + ' 未确认保存，请检查主题列表。' };
  });
}

async function buildCatalog() {
  skinRegistry.clear();
  const result = await core.listApprovedSkins();
  for (const skin of result) skinRegistry.set(skin.id, skin);
  return result;
}

function galleryPage() {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>beautiCode 皮肤中心</title><style>body{margin:0;background:#101114;color:#eee;font:14px system-ui}header{padding:18px 22px;border-bottom:1px solid #333}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;padding:20px}.card{padding:0;overflow:hidden;border:1px solid #444;border-radius:14px;background:#242424;color:inherit;text-align:left}.card img,.card video{display:block;width:100%;aspect-ratio:16/10;object-fit:cover}.card span{display:block;padding:10px}#msg{padding:10px 22px;color:#aaa}</style><header><b>beautiCode 皮肤中心</b><div>${spec.displayName} · 选择后应用到当前窗口，保存状态另行确认</div></header><div id="msg">正在读取…</div><main id="grid"></main><script>var token=${JSON.stringify(galleryToken)};fetch('/api/catalog?t='+token).then(r=>r.json()).then(d=>{msg.textContent='共 '+d.skins.length+' 款';d.skins.forEach(s=>{var b=document.createElement('button');b.className='card';var m=document.createElement('img');m.src='/media?id='+s.id+'&t='+token;m.loading='lazy';m.alt='';var n=document.createElement('span');n.textContent=s.name;b.append(m,n);b.onclick=()=>{msg.textContent='正在应用「'+s.name+'」…';fetch('/apply',{method:'POST',headers:{'content-type':'application/json','x-beauticode-media-token':token},body:JSON.stringify({id:s.id})}).then(r=>r.json()).then(v=>{msg.textContent=v.ok?'已应用「'+s.name+'」'+(v.saved?'，主题已保存':'，未确认保存，请检查主题列表。'):v.error})};grid.appendChild(b)})})</script></html>`;
}

function isLoopbackHost(value) {
  const host = String(value || '').replace(/^\[/, '').split(/[:\]]/)[0].toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function startGallery() {
  if (galleryServer) return Promise.resolve(galleryPort);
  const handler = async (request, response) => {
    if (!isLoopbackHost(request.headers.host)) { response.writeHead(403).end(); return; }
    const url = core.parseLocalRequestUrl(request, response);
    if (!url) return;
    const token = request.headers['x-beauticode-media-token'] || url.searchParams.get('t');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('cache-control', 'no-store');
    if (token !== galleryToken) { response.writeHead(403).end(JSON.stringify({ ok: false, error: 'bad token' })); return; }
    if (url.pathname === '/' || url.pathname === '/beauticode/gallery') {
      response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(galleryPage()); return;
    }
    if (url.pathname === '/api/catalog') {
      try {
        response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ skins: await buildCatalog(), url: core.SKIN_CENTER_ORIGIN }));
      } catch (error) {
        response.writeHead(502).end(JSON.stringify({ ok: false, skins: [], error: error.message }));
      }
      return;
    }
    const id = String(url.searchParams.get('id') || '');
    if (url.pathname === '/media') {
      const skin = skinRegistry.get(id);
      if (!skin) { response.writeHead(404).end(); return; }
      let download;
      try {
        download = await core.downloadApprovedAsset(skin, 'image', { directory: path.join(dataRoot, 'tmp', 'gallery'), signal: core.responseAbortSignal(response) });
        response.setHeader('content-type', download.contentType || 'application/octet-stream');
        try { await core.streamLocalFile(download.filePath, response); }
        finally { fs.rmSync(download.tempDir, { recursive: true, force: true }); }
      } catch (error) {
        response.writeHead(502).end(JSON.stringify({ ok: false, error: error.message }));
      }
      return;
    }
    if (url.pathname === '/apply' && request.method === 'POST') {
      // Never redirect a queued or downloading request to a replacement window.
      const connection = activeConnection;
      const current = () => connection && connection === activeConnection &&
        (!connection.ws || connection.ws.readyState === WebSocket.OPEN);
      let body = Buffer.alloc(0);
      request.on('data', (part) => { if (body.length < 4096) body = Buffer.concat([body, part]); });
      request.on('end', () => core.guardHttpHandler(async () => {
        try {
          const id = String(JSON.parse(body.toString('utf8')).id || '');
          if (!skinRegistry.has(id) || !current()) throw new Error(`${spec.displayName} 守护尚未连接。`);
          const result = await installOnlineSkinDesktop(id, { connection, signal: core.responseAbortSignal(response) });
          response.writeHead(result.ok ? 200 : 409).end(JSON.stringify(result));
        } catch (error) { response.writeHead(500).end(JSON.stringify({ ok: false, error: core.sanitizeControlCenterError(error) })); }
      })(request, response));
      return;
    }
    response.writeHead(404).end();
  };
  return new Promise((resolve) => {
    let port = args.host === 'cursor' ? 9381 : 9382;
    const tryPort = () => {
      if (port > 9390) { log.warn('皮肤中心端口耗尽。'); resolve(null); return; }
      const server = createServer(core.guardHttpHandler(handler));
      server.once('error', (error) => error.code === 'EADDRINUSE' ? (port++, tryPort()) : resolve(null));
      server.listen(port, '127.0.0.1', () => { galleryServer = server; galleryPort = port; resolve(port); });
    };
    tryPort();
  });
}

async function attachPreviewFileDesktop(connection, filePath, inputId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await connection.send('DOM.enable');
      let nodeId = 0;
      const evalRes = await connection.send('Runtime.evaluate', {
        expression: "document.getElementById(" + JSON.stringify(inputId) + ")",
        returnByValue: false,
      }).catch(() => null);
      const objectId = evalRes?.result?.objectId;
      if (objectId) {
        try {
          const reqNode = await connection.send('DOM.requestNode', { objectId }).catch(() => null);
          nodeId = reqNode?.nodeId || 0;
        } finally {
          await connection.send('Runtime.releaseObject', { objectId }).catch(() => {});
        }
      }
      if (!nodeId) {
        const doc = await connection.send('DOM.getDocument', { depth: 1 });
        const q = await connection.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: '#' + inputId,
        });
        nodeId = q.nodeId || q.result?.nodeId || 0;
      }
      if (!nodeId) {
        if (attempt === 0) { await new Promise((r) => setTimeout(r, 60)); continue; }
        return false;
      }
      await connection.send('DOM.setFileInputFiles', { files: [filePath], nodeId });
      return true;
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 60));
    }
  }
  return false;
}

async function enableControlCenter(connection) {
  const binding = core.CONTROL_CENTER_BINDING;
  await connection.send('Runtime.addBinding', { name: binding }).catch(() => {});
  const backend = core.createControlCenterBackend({
    host: args.host,
    listCurrentHostThemes: async () => {
      const raw = await evaluate(connection, 'window.__bcDesktopPersistGet?.()').catch(() => null);
      if (typeof raw !== 'string') return null;
      const state = JSON.parse(raw);
      const themes = Array.isArray(state?.themes) ? state.themes : [];
      return themes.map((t) => ({
        id: String(t.id),
        name: String(t.name),
        type: t.type === 'video' ? 'video' : t.type === 'scene' ? 'scene' : 'image',
        path: typeof t.path === 'string' ? t.path : undefined,
        current: !state.cleared && state.activeThemeId === t.id && state.wallpaper === t.path,
        builtin: t.type === 'scene',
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
      let themeId = input.themeId || null;
      let save = Boolean(input.filePath);
      if (themeId && !targetPath) {
        const raw = await evaluate(connection, 'window.__bcDesktopPersistGet?.()');
        const state = raw ? JSON.parse(raw) : null;
        const found = Array.isArray(state?.themes) ? state.themes.find((t) => t.id === themeId) : null;
        if (!found?.path) return { ok: false, error: '未找到该主题的本地文件。' };
        targetPath = found.path;
        themeName = found.name;
        save = false;
      }
      if (!targetPath) return { ok: false, error: '缺少壁纸文件路径。' };
      await enqueueGalleryApply(() => setFileInput(connection, targetPath, {
        mode: save ? 'gallery' : 'theme',
        name: themeName || '主题',
        themeId: save ? null : themeId,
        save,
      }));
      return { ok: true, message: `已应用「${themeName || '背景'}」到 ${spec.displayName}。` };
    },
    clearBackground: async () => {
      return await evaluate(connection, 'window.__bcDesktopControlClear ? window.__bcDesktopControlClear() : { ok: false, error: "入口未就绪。" }');
    },
    pickMedia: async () => {
      const picked = await pickFileNative().catch(() => '');
      if (!picked) return { cancelled: true };
      return { cancelled: false, path: picked, name: path.basename(picked) };
    },
    importLocalMedia: async ({ filePath, themeName }) => {
      await enqueueGalleryApply(() => setFileInput(connection, filePath, {
        mode: 'gallery',
        name: themeName,
        themeId: null,
        save: true,
      }));
      return { ok: true, message: `已将「${themeName}」设为背景。` };
    },
    editCurrentHostTheme: async (themeId, patch) => {
      return await evaluate(connection, `window.__bcDesktopControlEditTheme ? window.__bcDesktopControlEditTheme(${JSON.stringify(themeId)}, ${JSON.stringify(patch)}) : { ok: false, error: "入口未就绪。" }`);
    },
    deleteCurrentHostTheme: async (themeId) => {
      return await evaluate(connection, `window.__bcDesktopControlDeleteTheme ? window.__bcDesktopControlDeleteTheme(${JSON.stringify(themeId)}) : { ok: false, error: "入口未就绪。" }`);
    },
    relinkCurrentHostTheme: async (themeId, filePath) => {
      const checked = await validateMedia(filePath);
      const plan = await evaluate(connection, `window.__bcDesktopControlRelinkTheme ? window.__bcDesktopControlRelinkTheme(${JSON.stringify(themeId)}, ${JSON.stringify(checked.path)}) : { ok: false, error: "入口未就绪。" }`);
      if (!plan?.ok || !plan.apply) return plan;
      await enqueueGalleryApply(() => setFileInput(connection, checked.path, {
        mode: 'relink', themeId, previous: plan.previous, save: false,
      }));
      return { ok: true, message: '已重新关联并应用壁纸文件。' };
    },
    attachPreviewFile: (filePath, inputId) => attachPreviewFileDesktop(connection, filePath, inputId),
    onlineCatalog: async (query, signal) => {
      const skins = await core.listApprovedSkins({ query, signal });
      for (const skin of skins) skinRegistry.set(skin.id, skin);
      return { ok: true, skins, url: core.SKIN_CENTER_ORIGIN };
    },
    onlineInstall: async (skinId, signal) => {
      return await installOnlineSkinDesktop(skinId, { connection, signal });
    },
  });
  connection.onEvent((message) => {
    if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== binding) return;
    void (async () => {
      const parsed = core.parseControlCenterBindingPayload(message.params?.payload);
      if (!parsed) return;
      const ctxId = message.params?.executionContextId;
      if (!Number.isInteger(ctxId)) return;
      const isTop = await connection.send('Runtime.evaluate', {
        expression: 'window === window.top',
        contextId: ctxId,
        returnByValue: true,
      }).then((r) => r?.result?.value === true).catch(() => false);
      if (!isTop) return;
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
      await evaluate(connection, `window.__beauticodeControlCenterReply?.(${JSON.stringify(id)},${ok ? 'true' : 'false'},${JSON.stringify(reply)})`).catch(() => {});
    })();
  });
}

async function applyRuntime(connection, galleryUrl) {
  const result = await evaluate(connection, buildInjection(galleryUrl));
  if (result === 'no-anchor' || result === 'anchor-text-mismatch') {
    reportRuntimeDiagnosis(result === 'no-anchor' ? 'host-ui-updated' : 'anchor-text-mismatch');
    throw new Error(`DOM 兼容检查失败：${result}`);
  }
  await evaluate(connection, core.buildControlCenterModalScript({ host: args.host, transport: 'binding' })).catch(() => {});
  if (result === 'ok' || (result === 'already-installed' && connection.acceptedPersistState === undefined)) {
    delete connection.acceptedPersistState;
    let state = null;
    try {
      state = readPersistState(stateFile);
    } catch {
      log.warn('旧配置无法安全载入或超过容量上限；已保留原文件。');
      await evaluate(connection, 'window.__bcDesktopStateReadOnly?.()');
      reportRuntimeDiagnosis('ready');
      return result;
    }
    await core.reconcilePendingOnlineInstalls({
      dataDir: dataRoot,
      activeWallpaper: state?.wallpaper ?? null,
      knownThemePaths: Array.isArray(state?.themes) ? state.themes.map((t) => t?.path).filter(Boolean) : [],
      stateReadable: true,
    }).catch(() => {});
    if (state && await evaluate(connection, `window.__bcDesktopRestoreState(${JSON.stringify(state)})`) !== true) {
      await evaluate(connection, 'window.__bcDesktopStateReadOnly?.()');
      return result;
    }
    connection.acceptedPersistState = JSON.stringify(state);
    reportRuntimeDiagnosis('ready');
  }
  return result;
}

let lastRuntimeDiagnosis = '';
function reportRuntimeDiagnosis(state) {
  if (state === lastRuntimeDiagnosis) return;
  lastRuntimeDiagnosis = state;
  if (state === 'ready') log.info('实时诊断：CDP 目标、宿主锚点与背景入口均正常。');
  else if (state === 'host-ui-updated' || state === 'anchor-text-mismatch') {
    log.warn(`实时诊断：${state}；宿主页面契约不匹配，已停止注入。`);
  } else {
    log.warn(`实时诊断：${state}；正在尝试恢复背景入口。`);
  }
}

async function runSession(endpoint, handoff) {
  const wsUrl = shared.assertLoopbackDebuggerUrl(endpoint.target.webSocketDebuggerUrl, endpoint.port);
  const connection = await openWs(wsUrl);
  const closed = new Promise(resolve => connection.ws.addEventListener('close', resolve, { once: true }));
  let interval;
  let nextEndpoint = null;
  activeConnection = connection;
  try {
    await connection.send('Page.enable');
    if (args.clean) {
      await evaluate(connection, buildCleanup());
      return 'done';
    }
    const port = await startGallery();
    const galleryUrl = port ? `http://127.0.0.1:${port}/beauticode/gallery?t=${galleryToken}` : '';
    if (handoff) await evaluate(connection, buildCleanup());
    const offerStarInvitation = args.once ? undefined : await enableStarInvitation(connection).catch(() => {
      log.debug('GitHub Star 浏览器绑定不可用。');
    });
    if (!args.once) await enableControlCenter(connection).catch(() => {});
    await applyRuntime(connection, galleryUrl);
    log.info(`已注入 ${shared.safeTargetLabel(endpoint.target.url)} :${endpoint.port}`);

    let busy = false;
    let lastPick = 0;
    let lastApply = '';
    let lastSkin = 0;
    let lastControlCenter = 0;
    let lastLibrary = '';
    let lastDirty = 0;
    let failedSaveDirty = null;
    let nextSaveRetry = 0;
    let pageChecks = 0;
    let library;
    const snapshotExpression = `(() => {
      const a = document.querySelector(${JSON.stringify(spec.anchorSelector)});
      const label = a ? String(a.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase() : '';
      return {
        pick: window.__bcDesktopPickRequest || 0, apply: window.__bcDesktopApplyRequest || null,
        skin: window.__bcDesktopSkinCenterRequest || 0,
        controlCenter: window.__bcDesktopControlCenterRequest || 0,
        library: window.__bcDesktopLibraryRequest || null,
        switches: window.__bcDesktopTakeBackgroundSwitches?.(),
        dirty: window.__bcDesktopPersistDirty || 0,
        hasPersistence: typeof window.__bcDesktopPersistGet === 'function',
        entry: !!document.getElementById('beauticode-${args.host}-background-entry'),
        style: !!document.getElementById('beauticode-${args.host}-background-style'),
        stage: !!document.getElementById('beauticode-bg-stage'),
        anchor: !!a,
        anchorTextMatches: !!a && (${Boolean(spec.settings)} ||
          ${JSON.stringify((spec.anchorTexts || [spec.anchorText]).map(t => t.toLowerCase()))}.some(text => label.includes(text))),
      };
    })()`;

    async function flushState() {
      const snapshot = await evaluate(connection, `({
        dirty: window.__bcDesktopPersistDirty || 0,
        raw: window.__bcDesktopPersistGet?.(),
      })`);
      if (typeof snapshot.raw !== 'string') { lastDirty = 0; return; }
      if (snapshot.dirty === lastDirty) return;
      if (connection.acceptedPersistState === undefined) {
        // Drop the rejected page sample. Only re-enable writes after a
        // successful restore and a new read of the renderer state.
        const repaired = readPersistState(stateFile);
        if (!repaired || await evaluate(connection, `window.__bcDesktopRestoreState(${JSON.stringify(repaired)})`) !== true) {
          throw Object.assign(new Error('state-not-restored'), {code:'BEAUTICODE_STATE_PRESERVED'});
        }
        connection.acceptedPersistState = JSON.stringify(repaired);
        lastDirty = snapshot.dirty;
        failedSaveDirty = null;
        return;
      }
      writePersistState(stateFile, snapshot.raw, connection);
      lastDirty = snapshot.dirty;
      failedSaveDirty = null;
    }

    connection.confirmGallerySave = async file => {
      if (activeConnection !== connection || connection.acceptedPersistState === undefined) return false;
      await flushState();
      const disk = readPersistState(stateFile);
      return activeConnection === connection && connection.acceptedPersistState === JSON.stringify(disk) &&
        disk?.wallpaper === file && disk.themes?.some(t => t.id === disk.activeThemeId && t.path === file) === true;
    };

    async function flushBackgroundSwitches(switches) {
      if (!Array.isArray(switches)) return;
      try {
        for (const change of switches.slice(0, 3)) {
          if (typeof change?.previous !== 'string' || typeof change.next !== 'string') continue;
          const show = await core.recordBackgroundSwitch({
            previous: change.previous, next: change.next, outcome: 'applied',
          });
          if (show) await offerStarInvitation?.();
        }
      } catch {
        log.debug('GitHub Star 邀请处理失败。');
      }
    }

    async function considerPageSwitch() {
      if (!spec.targetHostnames?.length || args.once || ++pageChecks % 11 !== 0) return;
      const best = await shared.probeDesktopCdp(spec, endpoint.port, 700, { preferredTargetId: endpoint.target.id });
      if (!best || best.target.id === endpoint.target.id) return;
      await enqueueGalleryApply(async () => {
        // The invitation receipt is optional during navigation. Saving the
        // current wallpaper settings must still run if the old page drops it.
        const switches = await evaluate(connection, 'window.__bcDesktopTakeBackgroundSwitches?.()').catch(() => undefined);
        await flushBackgroundSwitches(switches);
        await flushState();
        // Keep this window when a newer edit arrived during the disk write.
        const result = await evaluate(connection, `(window.__bcDesktopPersistDirty || 0) === ${lastDirty} && (${buildCleanup()})`);
        if (result !== 'cleaned') return;
        nextEndpoint = best;
        log.info('可见页面更大，改挂到当前窗口。');
        connection.close();
      });
    }

    const tick = async () => {
      if (busy || connection.ws.readyState !== WebSocket.OPEN) return;
      busy = true;
      try {
        const snapshot = await evaluate(connection, snapshotExpression);
        await flushBackgroundSwitches(snapshot.switches);
        if (!snapshot.hasPersistence) {
          lastDirty = lastPick = lastSkin = lastControlCenter = 0;
          failedSaveDirty = null;
          lastApply = lastLibrary = '';
          library = undefined;
        } else if (snapshot.dirty !== lastDirty && (snapshot.dirty !== failedSaveDirty || Date.now() >= nextSaveRetry)) {
          try {
            await flushState();
          } catch (error) {
            if (error?.code === 'BEAUTICODE_STATE_PRESERVED') {
              if (failedSaveDirty === null) log.warn('旧配置无法安全载入或超过容量上限；已保留原文件。');
              await evaluate(connection, 'window.__bcDesktopStateReadOnly?.()').catch(() => {});
            } else if (failedSaveDirty === null) {
              log.warn('背景设置未能保存；保留当前窗口并稍后重试。');
            }
            failedSaveDirty = snapshot.dirty;
            nextSaveRetry = Date.now() + 5000;
          }
        }
        if (!snapshot.anchor || !snapshot.anchorTextMatches) {
          reportRuntimeDiagnosis('host-ui-updated');
          if (failedSaveDirty === null) {
            await evaluate(connection, buildCleanup());
            lastDirty = 0;
          }
          await considerPageSwitch();
          return;
        }
        if (!snapshot.entry || !snapshot.style || !snapshot.stage) {
          reportRuntimeDiagnosis(!snapshot.entry ? 'entry-missing' : 'partial-injection');
          await applyRuntime(connection, galleryUrl);
        } else {
          reportRuntimeDiagnosis('ready');
        }
        if (snapshot.pick && snapshot.pick !== lastPick) {
          lastPick = snapshot.pick;
          await evaluate(connection, 'window.__bcDesktopPickRequest=0');
          let picked = '';
          try { picked = await pickFileNative(); } catch {}
          if (picked) {
            try { await enqueueGalleryApply(() => setFileInput(connection, picked, { mode: 'import', save: false })); }
            catch (error) {
              log.warn(`导入背景失败：${error.message}`);
              await evaluate(connection, `window.__bcDesktopMessage?.(${JSON.stringify(String(error.message || spec.strings.missingFile))})`);
            }
          }
        }
        if (snapshot.apply?.requestId && snapshot.apply.requestId !== lastApply) {
          const request = snapshot.apply;
          lastApply = request.requestId;
          try {
            const project = request.mode === 'library' ? await library?.resolve(request.libraryId) : null;
            if (request.mode === 'library' && !project) throw new Error('Wallpaper selection expired.');
            await enqueueGalleryApply(() => setFileInput(connection, request.path, request, project, request.requestId));
          } catch {
            await evaluate(connection, `if(window.__bcDesktopApplyRequest?.requestId===${JSON.stringify(lastApply)}) {
              window.__bcDesktopApplyRequest=null;
              window.__bcDesktopMessage?.(${JSON.stringify(spec.strings.missingFile)});
            }`);
          }
        }
        if (spec.settings && snapshot.library?.requestId && snapshot.library.requestId !== lastLibrary) {
          const request = snapshot.library;
          lastLibrary = request.requestId;
          if (!library || request.refresh === true) {
            const roots = await core.discoverWallpaperRoots(path.join(dataRoot, '..', '..', 'wallpaper-library.json'));
            library = await core.WallpaperLibrary.scan(roots);
          }
          const limit = 80;
          const offset = Number.isSafeInteger(request.offset) && request.offset >= 0 ? request.offset : 0;
          const page = { ...library.list(offset, limit), offset, limit };
          await evaluate(connection, `window.__bcDesktopShowLibrary?.(${JSON.stringify(lastLibrary)},${JSON.stringify(page)})`);
        }
        if (snapshot.skin && snapshot.skin !== lastSkin) {
          lastSkin = snapshot.skin;
          await evaluate(connection, 'window.__bcDesktopSkinCenterRequest=0');
          if (galleryUrl) openExternal(galleryUrl);
        }
        if (snapshot.controlCenter && snapshot.controlCenter !== lastControlCenter) {
          lastControlCenter = snapshot.controlCenter;
          await evaluate(connection, 'window.__bcDesktopControlCenterRequest=0; window.BeauticodeControlCenter?.open?.({ tab: "library" });');
        }
        await considerPageSwitch();
      } finally { busy = false; }
    };

    await tick();
    if (args.once) {
      await flushState();
      return 'done';
    }
    interval = setInterval(() => tick().catch((error) => log.debug(error.message)), 180);
    await closed;
    return nextEndpoint;
  } finally {
    clearInterval(interval);
    if (activeConnection === connection) activeConnection = null;
    connection.close();
  }
}

const monitor = args.noRepair ? { close() {} } : shared.startDesktopStartupRepairMonitor(spec, log);
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  monitor.close();
  galleryServer?.close();
  activeConnection?.close();
});

let nextEndpoint = null;
do {
  const handoff = nextEndpoint !== null;
  const endpoint = nextEndpoint ?? await shared.discoverDesktopCdp(spec);
  nextEndpoint = null;
  if (endpoint) {
    try {
      const result = await runSession(endpoint, handoff);
      if (result === 'done') break;
      nextEndpoint = result;
      if (nextEndpoint) continue;
    } catch (error) {
      if (!String(error?.message || '').startsWith('DOM 兼容检查失败：')) log.warn(error.message);
      if (args.once || args.clean) { process.exitCode = 1; break; }
    }
  } else if (args.once || args.clean) {
    log.warn(`${spec.displayName} 没有可用的受控 CDP 页面。`);
    process.exitCode = 1;
    break;
  }
  if (!stopping) await new Promise((resolve) => setTimeout(resolve, 700));
} while (!stopping);

monitor.close();
galleryServer?.close();
