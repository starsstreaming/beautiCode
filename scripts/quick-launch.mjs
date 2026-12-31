import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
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
  if (host === 'cursor') {
    const { inspectCursorBundle } = await load('packages/beauticode-desktop/src/cursor-bundle.mjs');
    if (inspectCursorBundle(executable)?.blocked) {
      // Release builds reject the switch before creating the editor window.
      const child = spawn(executable, [], {
        cwd: path.dirname(executable), detached: true, stdio: 'ignore',
      });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      return 'launched-without-cdp';
    }
  }
  const port = await shared.pickAvailableDesktopPort(spec);
  await shared.launchDesktopWithCdp(executable, port);
  const ready = await shared.waitForDesktopCdp(spec, [port], 15_000);
  if (!ready) throw new Error('cdp-target-unavailable');
  return 'connected';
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
      return ready.launched ? 'connected' : 'already-connected';
    } catch (error) {
      throw mapWorkBuddyQuickLaunchError(error);
    }
  }
  if (Object.hasOwn(DESKTOP_SPEC_EXPORT, host)) return launchDesktop(host);
  throw new Error('unsupported-host');
}

async function workBuddyWindow(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "$rows=@(Get-NetTCPConnection -LocalAddress 127.0.0.1 -State Listen -LocalPort " + port + ")",
    "if($rows.Count -ne 1){exit 1}",
    "$p=Get-Process -Id $rows[0].OwningProcess",
    "@{executable=$p.Path;hidden=($p.MainWindowHandle -eq 0)} | ConvertTo-Json -Compress",
  ].join('\n');
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', script,
  ], { windowsHide: true, timeout: 5000, maxBuffer: 4096, encoding: 'utf8' });
  return JSON.parse(stdout);
}

// Only an explicit shortcut should wake the tray. Do not put this in the
// guardian's attach loop: a connected renderer can be intentionally hidden.
export async function wakeWorkBuddyFromTray(adapter, inspect = workBuddyWindow) {
  let port, launcher;
  try {
    const ready = await adapter.ensureWorkBuddyCdp({ launch: false, restartIfBlind: false });
    port = ready.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'unverified';
    const current = await inspect(port);
    if (current?.hidden === false) return 'visible';
    const local = file => typeof file === 'string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file);
    if (current?.hidden !== true || !local(current.executable)) return 'unverified';
    const app = adapter.findWorkBuddyExecutable();
    if (!local(app)) return 'unverified';
    launcher = fs.realpathSync.native(app);
    const running = fs.realpathSync.native(current.executable);
    if (!local(launcher) || !local(running) || path.basename(launcher).toLowerCase() !== 'workbuddy.exe' ||
        !fs.statSync(launcher).isFile() || !fs.statSync(running).isFile()) return 'unverified';
    const relative = path.relative(path.dirname(launcher), running).split(path.sep).join('/');
    if (path.relative(launcher, running) !== '' &&
        !/^(?:(?:versions\/)?(?:app-|v)?\d+(?:\.\d+)+(?:[-+][a-z0-9.-]+)?\/)?workbuddy-app\.exe$/i.test(relative)) {
      return 'unverified';
    }
  } catch {
    return 'unverified';
  }
  await adapter.launchWorkBuddyWithCdp(port, launcher);
  return 'restore-requested';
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
    if (host === 'workbuddy' && process.platform === 'win32' && state.result === 'already-connected') {
      state.window = await wakeWorkBuddyFromTray(await load('packages/adapter-workbuddy/dist/index.js'));
    }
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
