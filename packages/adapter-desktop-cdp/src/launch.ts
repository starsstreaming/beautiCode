import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { listLinuxProcesses, selectLinuxMainProcesses } from "@beauticode/core";
import { parseRemoteDebuggingFlags, probeDesktopCdp } from "./cdp.js";
import type { DesktopCdpHostSpec, DesktopProcess } from "./types.js";

const execFileAsync = promisify(execFile);
const WINDOWS_CIM_UTF8 = "$OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$OutputEncoding;";

function normalizedWinPath(value: string): string {
  try {
    return path.win32.normalize(value).toLowerCase();
  } catch {
    return String(value).toLowerCase();
  }
}

export function isDesktopMainProcess(
  spec: DesktopCdpHostSpec,
  commandLine: string,
  name: string,
  executablePath: string,
  platform = process.platform,
): boolean {
  if (platform === "linux") return isLinuxDesktopMainProcess(spec, commandLine, executablePath);
  if (platform !== "win32") return false;
  if (name.toLowerCase() !== spec.processName.toLowerCase()) return false;
  if (/(?:^|\s)--type(?:=|\s)/.test(commandLine)) return false;
  const actual = normalizedWinPath(executablePath);
  return spec.executableCandidates.some(
    (candidate) => normalizedWinPath(candidate) === actual,
  );
}

function canonicalLinuxPath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.posix.normalize(value);
  }
}

/** Linux identity is the resolved Electron binary, never a process name. */
export function isLinuxDesktopMainProcess(
  spec: DesktopCdpHostSpec,
  commandLine: string,
  executablePath: string,
): boolean {
  const candidates = spec.linux?.executableCandidates ?? [];
  if (!candidates.length || !executablePath) return false;
  if (/(?:^|\s)--type(?:=|\s)/.test(commandLine)) return false;
  const actual = canonicalLinuxPath(executablePath);
  return candidates.some((candidate) => canonicalLinuxPath(candidate) === actual);
}

/** Linux snapshot from /proc; helper and ELECTRON_RUN_AS_NODE children are excluded by parent image. */
export function listLinuxDesktopProcesses(spec: DesktopCdpHostSpec, strict = false): DesktopProcess[] {
  const rows = listLinuxProcesses(undefined, "/proc", strict);
  return selectLinuxMainProcesses(rows, (row) =>
    isLinuxDesktopMainProcess(spec, row.commandLine, row.executablePath),
  ).map((row) => {
    const flags = parseRemoteDebuggingFlags(row.commandLine);
    return {
      pid: row.pid,
      name: row.name,
      executablePath: row.executablePath,
      commandLine: row.commandLine,
      argv: row.argv,
      port: flags.safe ? flags.port : null,
      createdAtMs: row.createdAtMs,
    };
  });
}

export interface DesktopProcessSnapshotRow {
  pid: number;
  parentPid?: number;
  name: string;
  exe: string;
  cmd: string;
  created: number;
}

export function selectDesktopMainProcesses(
  spec: DesktopCdpHostSpec,
  rows: readonly DesktopProcessSnapshotRow[],
  platform = process.platform,
): DesktopProcess[] {
  const sameImagePids = new Set(rows.filter((row) =>
    row.name.toLowerCase() === spec.processName.toLowerCase(),
  ).map((row) => row.pid));
  return rows.filter((row) =>
    !sameImagePids.has(row.parentPid ?? -1) &&
    isDesktopMainProcess(spec, row.cmd, row.name, row.exe, platform),
  ).map((row) => {
    const flags = parseRemoteDebuggingFlags(row.cmd);
    return {
      pid: row.pid,
      name: row.name,
      executablePath: row.exe,
      commandLine: row.cmd,
      port: flags.safe ? flags.port : null,
      createdAtMs: Number.isFinite(row.created) && row.created > 0 ? row.created : null,
    };
  });
}

export async function listDesktopProcesses(
  spec: DesktopCdpHostSpec,
  strict = false,
): Promise<DesktopProcess[]> {
  if (process.platform === "linux") return listLinuxDesktopProcesses(spec, strict);
  if (process.platform !== "win32") return [];
  const escapedName = spec.processName.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop';",
    WINDOWS_CIM_UTF8,
    `Get-CimInstance Win32_Process -Filter \"Name='${escapedName}'\" | ForEach-Object {`,
    "$cmd=[string]$_.CommandLine;",
    "$exe=[string]$_.ExecutablePath;",
    "$created=0;",
    "try{$created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}catch{};",
    "$o=@{pid=$_.ProcessId;parentPid=$_.ParentProcessId;name=$_.Name;exe=$exe;cmd=$cmd;created=$created};",
    "($o | ConvertTo-Json -Compress -Depth 3)",
    "}",
  ].join(" ");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const rows: DesktopProcessSnapshotRow[] = [];
    for (const line of String(stdout ?? "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(line) as Record<string, unknown>;
      } catch (error) {
        if (strict) throw error;
        continue;
      }
      if (strict && (!raw || typeof raw.cmd !== "string" || !raw.cmd.trim() ||
          typeof raw.exe !== "string" || !raw.exe.trim() ||
          String(raw.name).toLowerCase() !== spec.processName.toLowerCase() ||
          raw.cmd.includes("\uFFFD") || raw.exe.includes("\uFFFD") ||
          !Number.isInteger(raw.pid) || Number(raw.pid) <= 0 || !(Number(raw.created) > 0))) {
        throw new Error("Incomplete desktop process snapshot");
      }
      rows.push({
        pid: Number(raw.pid) || 0,
        parentPid: Number(raw.parentPid) || 0,
        name: typeof raw.name === "string" ? raw.name : "",
        exe: typeof raw.exe === "string" ? raw.exe : "",
        cmd: typeof raw.cmd === "string" ? raw.cmd : "",
        created: Number(raw.created) || 0,
      });
    }
    return selectDesktopMainProcesses(spec, rows);
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

export function desktopExecutableCandidates(
  spec: DesktopCdpHostSpec,
  platform = process.platform,
): readonly string[] {
  if (platform === "linux") return spec.linux?.executableCandidates ?? [];
  return spec.executableCandidates;
}

export function findDesktopExecutable(spec: DesktopCdpHostSpec): string | null {
  for (const candidate of desktopExecutableCandidates(spec)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Continue to the next measured install location.
    }
  }
  return null;
}

export async function isLoopbackPortFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export async function pickAvailableDesktopPort(
  spec: DesktopCdpHostSpec,
): Promise<number> {
  for (const port of [spec.defaultPort, ...spec.candidatePorts]) {
    const own = await probeDesktopCdp(spec, port, 250);
    if (own || (await isLoopbackPortFree(port))) return port;
  }
  throw new Error(`${spec.displayName} 的受限 CDP 端口均被占用。`);
}

export function tokenizeCommandArguments(remainder: string): { valid: boolean; tokens: string[] } {
  if (remainder.includes("\uFFFD")) {
    return { valid: false, tokens: [] };
  }

  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < remainder.length; index += 1) {
    const char = remainder.charAt(index);

    if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    if (char === '"') {
      quote = '"';
      hasToken = true;
      continue;
    }

    if (char === "'" && (!hasToken || remainder.charAt(index - 1) === "=")) {
      const close = remainder.indexOf("'", index + 1);
      if (close > index && (close + 1 === remainder.length || /\s/.test(remainder.charAt(close + 1)))) {
        quote = "'";
        hasToken = true;
        continue;
      }
    }

    current += char;
    hasToken = true;
  }

  if (quote !== null) {
    return { valid: false, tokens: [] };
  }

  if (hasToken) {
    tokens.push(current);
  }

  return { valid: true, tokens };
}

export function buildDesktopLaunchCommand(
  executable: string,
  port: number | null,
  originalArguments: string | readonly string[] = "",
): { file: string; args: string[] } {
  const { valid, tokens } = typeof originalArguments === "string"
    ? tokenizeCommandArguments(originalArguments)
    : { valid: true, tokens: originalArguments };
  if (!valid) throw new Error("Invalid desktop launch arguments");
  const preserved: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--") break;
    const match = /^(--[A-Za-z0-9][A-Za-z0-9_.-]*)(?:=(.*))?$/.exec(token);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2];
    if (/^--remote-debugging-(port|address)$/i.test(key)) continue;
    if (/^--(user-data-dir|data-dir|profile-directory)$/i.test(key)) {
      if (value === undefined) { value = tokens[++i]; }
      if (!value || value.startsWith("--") || /[\x00-\x1f]/.test(value)) throw new Error("Invalid desktop profile");
      preserved.push(key + "=" + value);
    } else {
      // Never carry shell syntax or free positional arguments from the observed command.
      if (value !== undefined) value = value.split(/[;&|<>]/, 1)[0];
      preserved.push(value === undefined ? key : key + "=" + value);
    }
  }
  return {
    file: executable,
    args: [
      ...preserved,
      ...(port === null ? [] : ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`]),
    ],
  };
}

export function originalDesktopArguments(
  commandLine: string,
  executable: string,
): string {
  const raw = String(commandLine).trim();
  if (!raw) return "";
  let remainder = "";
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const end = raw.indexOf(raw.charAt(0), 1);
    remainder = end >= 0 ? raw.slice(end + 1) : "";
  } else if (raw.toLowerCase().startsWith(executable.toLowerCase()) &&
      (raw.length === executable.length || /\s/.test(raw.charAt(executable.length)))) {
    remainder = raw.slice(executable.length);
  } else {
    // argv[0] may be a launcher symlink or the basename of the resolved image.
    // Only take its arguments. The executable still comes from the verified row.
    const space = raw.search(/\s/);
    if (space >= 0) remainder = raw.slice(space);
  }
  return remainder.trim();
}

export async function launchDesktopWithCdp(
  executable: string,
  port: number | null,
  originalArguments: string | readonly string[] = "",
): Promise<void> {
  const command = buildDesktopLaunchCommand(executable, port, originalArguments);
  if (process.platform === "win32") {
    const psLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;
    // Start-Process joins ArgumentList with spaces; quote for the Windows
    // child argv parser before quoting the result as PowerShell literal text.
    const windowsArg = (arg: string) => /[\s"]/.test(arg)
      ? '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
      : arg;
    const script = [
      "$ErrorActionPreference='Stop';",
      `Start-Process -FilePath ${psLiteral(command.file)} `,
      `-WorkingDirectory ${psLiteral(path.win32.dirname(command.file))} `,
      `-ArgumentList @(${command.args.map(windowsArg).map(psLiteral).join(",")}) | Out-Null;`,
    ].join("");
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { windowsHide: true, timeout: 10_000 },
    );
    return;
  }
  // POSIX spawn receives logical argv directly (quotes are not data).
  const child = spawn(command.file, command.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}

export function buildWindowsDesktopProcessStartScript(
  spec: DesktopCdpHostSpec,
  parentPid: number,
): string {
  const processBase = path.win32.basename(spec.processName, ".exe").replace(/'/g, "''");
  return [
    "$ErrorActionPreference='SilentlyContinue';",
    WINDOWS_CIM_UTF8,
    "while($true){",
    `if(-not (Get-Process -Id ${Math.max(0, Math.trunc(parentPid))} -ErrorAction SilentlyContinue)){break};`,
    "$rows=@();",
    `$matches=Get-CimInstance Win32_Process -Filter \"Name='${processBase}.exe'\" -ErrorAction SilentlyContinue;`,
    "$sameImagePids=@{};",
    "foreach($p in @($matches)){if($null -ne $p){$sameImagePids[[int]$p.ProcessId]=$true}};",
    "foreach($p in @($matches)){",
    "$pidValue=[int]$p.ProcessId;",
    "if($null -eq $p){continue};",
    "if($sameImagePids.ContainsKey([int]$p.ParentProcessId)){continue};",
    "$cmd=[string]$p.CommandLine;",
    "if(-not $cmd -or $cmd -match '(?:^|\\s)--type(?:=|\\s)'){continue};",
    "$exe=[string]$p.ExecutablePath;",
    "if(-not $exe){continue};",
    "$created=0;",
    "try{$created=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}catch{};",
    "if($created -le 0){continue};",
    "$o=@{pid=$pidValue;name=[string]$p.Name;exe=$exe;cmd=$cmd;created=$created};",
    "$rows += $o;",
    "}",
    "([pscustomobject]@{snapshot=$true;rows=$rows} | ConvertTo-Json -Compress -Depth 4);",
    "Start-Sleep -Milliseconds 500;",
    "}",
  ].join(" ");
}
