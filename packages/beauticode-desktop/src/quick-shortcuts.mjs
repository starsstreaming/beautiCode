import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { fileURLToPath } from 'node:url';

const NAMES = Object.freeze({ codex: 'Codex', workbuddy: 'WorkBuddy', cursor: 'Cursor', doubao: 'Doubao', doubaowork: 'DoubaoWork' });
const CONTROL_CENTER_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'beauticode-desktop.mjs');

function psLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function linuxDataHome(options = {}) {
  const xdg = options.xdgDataHome || process.env.XDG_DATA_HOME;
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(options.home || os.homedir(), '.local', 'share');
}

export function stableQuickLauncher(host, options = {}) {
  if (!NAMES[host]) throw new Error('unsupported-quick-launch-host');
  if ((options.platform || process.platform) === 'linux') {
    const local = options.localAppData || linuxDataHome(options);
    return host === 'codex'
      ? path.join(local, 'beautiCode', 'codex-plugin', 'launcher.sh')
      : path.join(local, 'beautiCode', 'runtime', host, 'launcher.sh');
  }
  const local = options.localAppData || process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return host === 'codex'
    ? path.join(local, 'beautiCode', 'codex-plugin', 'launcher.ps1')
    : path.join(local, 'beautiCode', 'runtime', host, 'launcher.ps1');
}

/** Create only an owned Start Menu link; a same-named foreign link is a conflict. */
export function installHostQuickShortcut(host, options = {}) {
  if ((options.platform || process.platform) === 'linux') return installLinuxQuickShortcut(host, options);
  if (process.platform !== 'win32') throw new Error('windows-only');
  if (!NAMES[host]) throw new Error('unsupported-quick-launch-host');
  const launcher = options.launcher || stableQuickLauncher(host, options);
  if (!path.win32.isAbsolute(launcher) || !fs.existsSync(launcher)) throw new Error('stable-launcher-missing');
  const appData = options.appData || process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const programsDir = options.programsDir || path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'beautiCode');
  fs.mkdirSync(programsDir, { recursive: true });
  const shortcutPath = path.join(programsDir, `beautiCode ${NAMES[host]} (背景).lnk`);
  // WScript shortcut persistence can reject Unicode filenames on an English Windows image.
  // Use a private ASCII alias for COM reads/writes; the filesystem publishes the unchanged display name without overwrite.
  const temporaryPath = path.join(programsDir, `.beauticode-${randomUUID()}.lnk`);
  const description = `beautiCode quick launch for ${host}`;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    `$shortcutPath=${psLiteral(shortcutPath)}`,
    `$temporaryPath=${psLiteral(temporaryPath)}`,
    `$launcher=${psLiteral(launcher)}`,
    `$description=${psLiteral(description)}`,
    "$target=(Join-Path $env:WINDIR 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')",
    "  $arguments='-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " + '"' + "' + $launcher + '" + '"' + " --quick-launch'",
    'try {',
    "$shell=New-Object -ComObject WScript.Shell",
    "if(Test-Path -LiteralPath $shortcutPath){",
    "  [System.IO.File]::Copy($shortcutPath,$temporaryPath)",
    "  $existing=$shell.CreateShortcut($temporaryPath)",
    "  if($existing.Description -ne $description -or $existing.Arguments -ne $arguments -or $existing.TargetPath -ine $target){throw 'shortcut-conflict'}",
    "  [Console]::Out.WriteLine('present')",
    '}else{',
    "  $link=$shell.CreateShortcut($temporaryPath)",
    "  $link.TargetPath=$target",
    "  $link.Arguments=$arguments",
    "  $link.WorkingDirectory=(Split-Path -Parent $launcher)",
    "  $link.WindowStyle=7",
    "  $link.Description=$description",
    "  $link.Save()",
    "  [System.IO.File]::Move($temporaryPath,$shortcutPath)",
    "  [Console]::Out.WriteLine('created')",
    '}',
    '} catch {',
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    '  exit 1',
    '} finally {',
    "  [System.IO.File]::Delete($temporaryPath)",
    '}',
  ].join('\n');
  let operationError;
  try {
    const result = (options.spawnSync || spawnSync)('powershell.exe', ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8', windowsHide: true, timeout: 8_000, maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) {
      const code = result.error?.code || (/shortcut-conflict/.test(String(result.stderr)) ? 'shortcut-conflict' : `exit-${result.status ?? 'unknown'}`);
      const detail = result.error ? '' : String(result.stderr || result.stdout || '')
        .replaceAll(launcher, '[path]').replaceAll(shortcutPath, '[path]').replaceAll(temporaryPath, '[path]').replaceAll(programsDir, '[path]')
        .replace(/(?:https?|file):\/\/[^\s"'<>]+/gi, '[url]')
        .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^"'<>\r\n]+/g, '[path]')
        .replace(/[\x00-\x1f]+/g, ' ').trim().slice(0, 500);
      throw Object.assign(new Error(`shortcut-create-failed: ${code}${detail ? `: ${detail}` : ''}`), { code });
    }
    const outcome = String(result.stdout).trim();
    if (outcome !== 'created' && outcome !== 'present') throw new Error('shortcut-result-invalid');
    return { outcome, path: shortcutPath };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try { fs.rmSync(temporaryPath, { force: true }); }
    catch (error) {
      const code = error.code || "unknown";
      const detail = operationError ? `${operationError.message}; ` : "";
      throw Object.assign(new Error(`${detail}shortcut-temp-cleanup-failed: ${code}`), { code });
    }
  }
}

const LINUX_ICONS = Object.freeze({ codex: 'chatgpt', workbuddy: 'workbuddy', cursor: 'co.anysphere.cursor', doubao: 'doubao' });

/** Match the same three ownership fields used at creation, including the launcher path. */
export function removeWindowsQuickShortcut(host, options = {}) {
  if (!NAMES[host]) throw new Error('unsupported-quick-launch-host');
  const launcher = options.launcher || stableQuickLauncher(host, options);
  const appData = options.appData || process.env.APPDATA || path.join(options.home || os.homedir(), 'AppData', 'Roaming');
  const programs = options.programsDir || path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'beautiCode');
  const file = path.join(programs, `beautiCode ${NAMES[host]} (背景).lnk`);
  if (!fs.existsSync(file)) return false;
  const temporary = path.join(programs, `.beauticode-${randomUUID()}.lnk`);
  const script = [
    "$ErrorActionPreference='Stop'",
    `$file=${psLiteral(file)};$tmp=${psLiteral(temporary)};$launcher=${psLiteral(launcher)}`,
    "try{[IO.File]::Copy($file,$tmp);$shell=New-Object -ComObject WScript.Shell;$link=$shell.CreateShortcut($tmp)",
    "$target=Join-Path $env:WINDIR 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'",
    `$description=${psLiteral(`beautiCode quick launch for ${host}`)}`,
    "$arguments='-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"'+$launcher+'\" --quick-launch'",
    "if($link.Description -ne $description -or $link.TargetPath -ine $target -or $link.Arguments -ne $arguments){throw 'shortcut-conflict'}",
    "if([Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -cne [Convert]::ToBase64String([IO.File]::ReadAllBytes($tmp))){throw 'shortcut-changed'}",
    "[IO.File]::Delete($file)}finally{[IO.File]::Delete($tmp)}",
  ].join('\n');
  try {
    const result = (options.spawnSync || spawnSync)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    if (result.error || result.status !== 0) throw new Error('shortcut-remove-failed: ownership or runtime check failed');
    return true;
  } finally { fs.rmSync(temporary, { force: true }); }
}

function desktopExecQuote(value) {
  // Same rules as portable-runtime desktopExecQuote (Desktop Entry spec).
  return `"${String(value).replace(/["`$\\]/g, (char) => `\\${char}`).replaceAll('%', '%%')}"`;
}

/** XDG application entry; an existing same-named entry we do not own is a conflict. */
function installLinuxQuickShortcut(host, options) {
  if (!NAMES[host] || host === 'doubao' || host === 'doubaowork') throw new Error('unsupported-quick-launch-host');
  const launcher = options.launcher || stableQuickLauncher(host, { ...options, platform: 'linux' });
  if (!path.isAbsolute(launcher) || !fs.existsSync(launcher)) throw new Error('stable-launcher-missing');
  const applicationsDir = options.programsDir || path.join(linuxDataHome(options), 'applications');
  const shortcutPath = path.join(applicationsDir, `beautiCode-${host}-background.desktop`);
  const exec = `${desktopExecQuote('/bin/sh')} ${desktopExecQuote(launcher)} --quick-launch`;
  const content = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=beautiCode ${NAMES[host]} (背景)`,
    `Comment=beautiCode quick launch for ${host}`,
    `Exec=${exec}`,
    `Icon=${LINUX_ICONS[host]}`,
    'Terminal=false',
    'Categories=Utility;',
    'X-BeautiCode-Managed=true',
    '',
  ].join('\n');
  let existing = null;
  try { existing = fs.readFileSync(shortcutPath, 'utf8'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (existing != null) {
    if (!/^X-BeautiCode-Managed=true$/m.test(existing) || !existing.includes(`Exec=${exec}`)) throw new Error('shortcut-conflict');
    return { outcome: 'present', path: shortcutPath };
  }
  fs.mkdirSync(applicationsDir, { recursive: true });
  const temporaryPath = path.join(applicationsDir, `.beauticode-${randomUUID()}.tmp`);
  fs.writeFileSync(temporaryPath, content, { mode: 0o644 });
  try {
    fs.linkSync(temporaryPath, shortcutPath); // fails instead of overwriting a racing foreign file
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error('shortcut-conflict');
    throw error;
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
  return { outcome: 'created', path: shortcutPath };
}

/** Remove only our own XDG application entry (uninstall). */
export function removeLinuxQuickShortcut(host, options = {}) {
  const shortcutPath = path.join(options.programsDir || path.join(linuxDataHome(options), 'applications'), `beautiCode-${host}-background.desktop`);
  try {
    if (!/^X-BeautiCode-Managed=true$/m.test(fs.readFileSync(shortcutPath, 'utf8'))) return false;
  } catch { return false; }
  fs.rmSync(shortcutPath, { force: true });
  return true;
}

export function stableControlCenterLauncher(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'linux') {
    const local = options.localAppData || linuxDataHome(options);
    return path.join(local, 'beautiCode', 'control-center', 'launcher.sh');
  }
  const local = options.localAppData || process.env.LOCALAPPDATA || path.join(options.home || os.homedir(), 'AppData', 'Local');
  return path.join(local, 'beautiCode', 'control-center', 'launcher.ps1');
}

export function writeControlCenterLauncher(options = {}) {
  const platform = options.platform || process.platform;
  const launcher = options.launcher || stableControlCenterLauncher(options);
  const cliPath = options.cliPath || CONTROL_CENTER_CLI;
  const nodePath = options.nodePath || process.execPath;
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  if (platform === 'linux') {
    const script = [
      '#!/bin/sh',
      'set -eu',
      `NODE_BIN=${JSON.stringify(nodePath)}`,
      `CLI_PATH=${JSON.stringify(cliPath)}`,
      'if [ -x "$NODE_BIN" ] && [ -f "$CLI_PATH" ]; then exec "$NODE_BIN" "$CLI_PATH" ui "$@"; fi',
      'if command -v beauticode-desktop >/dev/null 2>&1; then exec beauticode-desktop ui "$@"; fi',
      'exit 1',
      '',
    ].join('\n');
    fs.writeFileSync(launcher, script, { mode: 0o755 });
    return launcher;
  }
  const script = [
    'param([string]$HostName = "")',
    "$ErrorActionPreference = 'Stop'",
    `$nodeBin = ${psLiteral(nodePath)}`,
    `$cliPath = ${psLiteral(cliPath)}`,
    '$uiArgs = @("ui")',
    'if ($HostName) { $uiArgs += @("--host", $HostName) }',
    'if ((Test-Path -LiteralPath $nodeBin) -and (Test-Path -LiteralPath $cliPath)) {',
    '  & $nodeBin $cliPath @uiArgs',
    '  exit $LASTEXITCODE',
    '}',
    '$cmd = Get-Command beauticode-desktop -ErrorAction SilentlyContinue',
    'if ($cmd) { & $cmd.Source @uiArgs; exit $LASTEXITCODE }',
    'exit 1',
    '',
  ].join('\r\n');
  fs.writeFileSync(launcher, script, 'utf8');
  return launcher;
}

/** Create an owned Start Menu / application entry for the unified beautiCode Control Center. */
export function installControlCenterShortcut(options = {}) {
  const platform = options.platform || process.platform;
  const launcher = writeControlCenterLauncher(options);
  if (platform === 'linux') {
    const applicationsDir = options.programsDir || path.join(linuxDataHome(options), 'applications');
    const shortcutPath = path.join(applicationsDir, 'beautiCode-control-center.desktop');
    const exec = `${desktopExecQuote('/bin/sh')} ${desktopExecQuote(launcher)}`;
    const content = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=beautiCode 控制中心',
      'Comment=beautiCode theme manager, diagnostics and one-click repair',
      `Exec=${exec}`,
      'Terminal=false',
      'Categories=Utility;',
      'X-BeautiCode-Managed=true',
      '',
    ].join('\n');
    let existing = null;
    try { existing = fs.readFileSync(shortcutPath, 'utf8'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (existing != null) {
      if (!/^X-BeautiCode-Managed=true$/m.test(existing) || !existing.includes(`Exec=${exec}`)) throw new Error('shortcut-conflict');
      return { outcome: 'present', path: shortcutPath, launcher };
    }
    fs.mkdirSync(applicationsDir, { recursive: true });
    const temporaryPath = path.join(applicationsDir, `.beauticode-${randomUUID()}.tmp`);
    fs.writeFileSync(temporaryPath, content, { mode: 0o644 });
    try { fs.linkSync(temporaryPath, shortcutPath); }
    catch (error) {
      if (error?.code === 'EEXIST') throw new Error('shortcut-conflict');
      throw error;
    } finally { fs.rmSync(temporaryPath, { force: true }); }
    return { outcome: 'created', path: shortcutPath, launcher };
  }
  if (platform !== 'win32') throw new Error('windows-or-linux-only');
  const appData = options.appData || process.env.APPDATA || path.join(options.home || os.homedir(), 'AppData', 'Roaming');
  const programsDir = options.programsDir || path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'beautiCode');
  fs.mkdirSync(programsDir, { recursive: true });
  const shortcutPath = path.join(programsDir, 'beautiCode 控制中心.lnk');
  const temporaryPath = path.join(programsDir, `.beauticode-${randomUUID()}.lnk`);
  const description = 'beautiCode control center (themes and doctor)';
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    `$shortcutPath=${psLiteral(shortcutPath)}`,
    `$temporaryPath=${psLiteral(temporaryPath)}`,
    `$launcher=${psLiteral(launcher)}`,
    `$description=${psLiteral(description)}`,
    "$target=(Join-Path $env:WINDIR 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')",
    "  $arguments='-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " + '"' + "' + $launcher + '" + '"' + "'",
    'try {',
    "$shell=New-Object -ComObject WScript.Shell",
    "if(Test-Path -LiteralPath $shortcutPath){",
    "  [System.IO.File]::Copy($shortcutPath,$temporaryPath)",
    "  $existing=$shell.CreateShortcut($temporaryPath)",
    "  if($existing.Description -ne $description -or $existing.Arguments -ne $arguments -or $existing.TargetPath -ine $target){throw 'shortcut-conflict'}",
    "  [Console]::Out.WriteLine('present')",
    '}else{',
    "  $link=$shell.CreateShortcut($temporaryPath)",
    "  $link.TargetPath=$target",
    "  $link.Arguments=$arguments",
    "  $link.WorkingDirectory=(Split-Path -Parent $launcher)",
    "  $link.WindowStyle=7",
    "  $link.Description=$description",
    "  $link.Save()",
    "  [System.IO.File]::Move($temporaryPath,$shortcutPath)",
    "  [Console]::Out.WriteLine('created')",
    '}',
    '} catch {',
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    '  exit 1',
    '} finally {',
    "  [System.IO.File]::Delete($temporaryPath)",
    '}',
  ].join('\n');
  try {
    const result = (options.spawnSync || spawnSync)('powershell.exe', ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8', windowsHide: true, timeout: 8_000, maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) {
      const code = result.error?.code || (/shortcut-conflict/.test(String(result.stderr)) ? 'shortcut-conflict' : `exit-${result.status ?? 'unknown'}`);
      throw Object.assign(new Error(`control-center-shortcut-failed: ${code}`), { code });
    }
    const outcome = String(result.stdout).trim();
    if (outcome !== 'created' && outcome !== 'present') throw new Error('shortcut-result-invalid');
    return { outcome, path: shortcutPath, launcher };
  } finally {
    try { fs.rmSync(temporaryPath, { force: true }); } catch { /* ignore */ }
  }
}
