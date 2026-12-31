import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.basename(here).toLowerCase() === 'scripts' ? path.dirname(here) : here;

export function decideDesktopQuickLaunch(processes) {
  if (processes.length > 1) return 'ambiguous';
  if (processes.length === 0) return 'launch';
  return processes[0].port == null ? 'already-running-blind' : 'already-running-cdp';
}

const SAFE_FAILURE_CODES = new Set([
  'multiple-main-processes',
  'already-running-without-cdp',
  'cdp-target-unavailable',
  'host-startup-failed',
  'executable-not-found',
  'windows-only',
  'unsupported-platform',
  'unsupported-host',
]);

export function quickLaunchFailureCode(error) {
  const code = error && typeof error === 'object' ? error.code : null;
  if (typeof code === 'string' && SAFE_FAILURE_CODES.has(code)) return code;
  return error instanceof Error && SAFE_FAILURE_CODES.has(error.message)
    ? error.message
    : 'unexpected-error';
}

export function mapWorkBuddyQuickLaunchError(error) {
  const code = error && typeof error === 'object' ? error.code : null;
  if (typeof code === 'string' && SAFE_FAILURE_CODES.has(code)) {
    return new Error(code);
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes('找不到 WorkBuddy')) return new Error('executable-not-found');
  if (msg.includes('多个 WorkBuddy') || msg.includes('多个主进程')) return new Error('multiple-main-processes');
  if (msg.includes('未开启 CDP') || msg.includes('没有开启 CDP')) return new Error('already-running-without-cdp');
  if (msg.includes('CDP')) return new Error('cdp-target-unavailable');
  return error instanceof Error ? error : new Error(msg);
}

async function load(relative) {
  return import(pathToFileURL(path.join(runtimeRoot, relative)).href);
}

const DESKTOP_SPEC_EXPORT = Object.freeze({
  cursor: 'CURSOR_CDP_SPEC',
  doubao: 'DOUBAO_CDP_SPEC',
  doubaowork: 'DOUBAOWORK_CDP_SPEC',
});

async function launchDesktop(host) {
  const specName = DESKTOP_SPEC_EXPORT[host];
  const shared = await load('packages/adapter-desktop-cdp/dist/index.js');
  const adapter = await load(`packages/adapter-${host}/dist/index.js`);
  const spec = adapter[specName];
  const processes = await shared.listDesktopProcesses(spec);
  const decision = decideDesktopQuickLaunch(processes);
  if (decision === 'ambiguous') throw new Error('multiple-main-processes');
  if (decision === 'already-running-blind') throw new Error('already-running-without-cdp');
  if (decision === 'already-running-cdp') {
    const ready = await shared.waitForDesktopCdp(spec, [processes[0].port], 15_000);
    if (!ready) throw new Error('cdp-target-unavailable');
    return 'already-connected';
  }
  const executable = shared.findDesktopExecutable(spec);
  if (!executable) throw new Error('executable-not-found');
  const port = await shared.pickAvailableDesktopPort(spec);
  await shared.launchDesktopWithCdp(executable, port);
  const ready = await shared.waitForDesktopCdp(spec, [port], 15_000);
  if (!ready) throw new Error('cdp-target-unavailable');
  return 'connected';
}

// A cold renderer can expose CDP well before the workspace is usable. Never
// restart it here or borrow another window's successful health observation.
async function workBuddyLaunchResult(port, deps) {
  const inspect = deps.inspectWorkBuddyUiHealth ??
    (await load('packages/adapter-workbuddy/dist/index.js')).inspectWorkBuddyUiHealth;
  const pause = deps.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = performance.now() + 12_000;
  for (let i = 0; i < 8; i++) {
    if (i) await pause(600);
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    let timer, ui;
    try {
      ui = await Promise.race([
        inspect(port),
        new Promise(resolve => { timer = setTimeout(resolve, remaining); }),
      ]);
    } catch {
      continue; // The renderer can disappear while the splash is closing.
    } finally {
      clearTimeout(timer);
    }
    if (!ui || ui.port !== port || ui.cdp !== 'connected' || ui.client !== 'running') continue;
    if (ui.state === 'host-startup-failed') throw new Error('host-startup-failed');
    if (ui.state === 'host-starting') continue;
    if (ui.anchor && ui.entry && ui.style && ui.stage) return 'connected';
  }
  return 'cdp-connected-ui-pending';
}

export async function runQuickLaunch(host, deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32' && platform !== 'linux') throw new Error('unsupported-platform');
  if (platform === 'linux' && (host === 'doubao' || host === 'doubaowork')) throw new Error('unsupported-host');
  if (host === 'codex-plugin') {
    const packed = path.join(runtimeRoot, 'vendor', 'adapter-codex', 'index.js');
    const { ensureCodexCdp } = deps.ensureCodexCdp
      ? { ensureCodexCdp: deps.ensureCodexCdp }
      : await load(fs.existsSync(packed)
        ? 'vendor/adapter-codex/index.js'
        : 'packages/adapter-codex/dist/index.js');
    const ready = await ensureCodexCdp({ restartIfBlind: false, timeoutMs: 20_000 });
    return ready.launched ? 'connected' : 'already-connected';
  }
  if (host === 'workbuddy') {
    const { ensureWorkBuddyCdp } = deps.ensureWorkBuddyCdp
      ? { ensureWorkBuddyCdp: deps.ensureWorkBuddyCdp }
      : await load('packages/adapter-workbuddy/dist/index.js');
    try {
      const ready = await ensureWorkBuddyCdp({ restartIfBlind: false, timeoutMs: 20_000 });
      return ready.launched ? await workBuddyLaunchResult(ready.port, deps) : 'already-connected';
    } catch (error) {
      throw mapWorkBuddyQuickLaunchError(error);
    }
  }
  if (Object.hasOwn(DESKTOP_SPEC_EXPORT, host)) return launchDesktop(host);
  throw new Error('unsupported-host');
}

async function main() {
  const host = String(process.argv[2] || '').toLowerCase();
  const dataHost = host === 'codex-plugin' ? 'codex' : host;
  const base = process.env.LOCALAPPDATA || (process.platform === 'linux'
    ? (process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share'))
    : path.join(os.homedir(), 'AppData', 'Local'));
  const file = path.join(base, 'beautiCode', 'hosts', dataHost, 'quick-launch.json');
  let state;
  try {
    state = { at: new Date().toISOString(), result: await runQuickLaunch(host) };
  } catch (error) {
    // The shortcut is hidden; retain a bounded local diagnostic without URLs or command lines.
    state = { at: new Date().toISOString(), result: 'failed', reason: quickLaunchFailureCode(error) };
    process.exitCode = 1;
  }
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, JSON.stringify(state) + '\n', 'utf8');
  process.stdout.write(JSON.stringify(state) + '\n');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase()) {
  await main();
}
