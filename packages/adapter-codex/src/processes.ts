import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { listLinuxProcesses, readLinuxProcess, selectLinuxMainProcesses, signalLinuxProcess } from "@beauticode/core";
import { parseRemoteDebuggingFlags } from "./host-discover.js";

const execFileAsync = promisify(execFile);

export interface CodexProcess {
  pid: number;
  name: string;
  executablePath: string;
  commandLine: string;
  port: number | null;
  /** Main-process creation time. Null means it is unsafe to auto-restart. */
  createdAtMs: number | null;
}

const CODEX_CLI_EXEC_PATTERNS = [
  // Standalone OpenAI Codex CLI under ...\OpenAI\Codex\bin\[<hash>\]codex(.exe)
  /(?:^|\/)openai\/codex\/bin\/(?:[^/]+\/)?codex(?:\.exe)?$/,
  // npm / pnpm / yarn package layouts for @openai/codex or node_modules/.bin shims
  /(?:^|\/)node_modules\/(?:@openai\/codex(?:-[^/]+)?\/|\.bin\/)/,
  /(?:^|\/)@openai\/codex(?:-[^/]+)?\/.*\/codex(?:\.exe)?$/,
  // Confirmed CLI tool binary directories (immediate parent bin/shims/npm dir,
  // never arbitrary ancestor directories named "bin" in a user profile path).
  /(?:^|\/)(?:\.cargo|\.local|\.bun|\.volta|\.pnpm|\.npm-global|homebrew|linuxbrew|usr\/local|usr)\/bin\/codex(?:\.exe)?$/,
  /(?:^|\/)(?:scoop\/shims|\.asdf\/shims|appdata\/roaming\/npm)\/codex(?:\.exe|\.cmd)?$/,
];

const CODEX_CLI_SUBCOMMANDS = new Set([
  "app-server",
  "exec-server",
  "remote-control",
  "mcp-server",
  "mcp",
  "exec",
  "proto",
  "resume",
  "login",
  "logout",
  "completion",
  "sandbox",
  "cloud",
  "apply",
  "fork",
  "review",
]);

const CODEX_CLI_SHORT_FLAGS = new Set(["-c", "-i", "-m", "-s", "-a", "-C", "-p"]);

const CODEX_CLI_VALUE_FLAGS = new Set([
  "--config",
  "--image",
  "--model",
  "--local-provider",
  "--profile",
  "--enable",
  "--disable",
  "--sandbox",
  "--ask-for-approval",
  "--cd",
  "--add-dir",
  "--remote",
  "--remote-auth-token-env",
]);

const CODEX_CLI_LONG_FLAGS = new Set([
  ...CODEX_CLI_VALUE_FLAGS,
  "--oss",
  "--search",
  "--no-alt-screen",
  "--no-daemon",
  "--strict-config",
  "--worktree",
  "--approve-for-me",
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust",
]);

const DESKTOP_VALUE_FLAGS = new Set([
  "--user-data-dir",
  "--profile-directory",
  "--data-dir",
  "--remote-debugging-port",
  "--remote-debugging-address",
  "--lang",
  "--proxy-server",
  "--log-file",
  "--crash-dumps-dir",
  "--disk-cache-dir",
  "--title",
  "--window-size",
  "--window-position",
]);

function splitExecutableAndArgs(
  commandLine: string,
  exePath = "",
): { execToken: string; argsText: string } {
  const trimmed = commandLine.trim();
  if (!trimmed) return { execToken: "", argsText: "" };
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    const close = trimmed.indexOf(quote, 1);
    if (close > 0) {
      return {
        execToken: trimmed.slice(1, close),
        argsText: trimmed.slice(close + 1).trim(),
      };
    }
  }
  const cleanExe = exePath.trim();
  if (
    cleanExe &&
    trimmed.toLowerCase().startsWith(cleanExe.toLowerCase()) &&
    (trimmed.length === cleanExe.length || /\s/.test(trimmed[cleanExe.length]!))
  ) {
    return {
      execToken: trimmed.slice(0, cleanExe.length),
      argsText: trimmed.slice(cleanExe.length).trim(),
    };
  }
  const codexExeMatch = /^((?:.+?[\\/])?(?:chatgpt|codex)\.exe)(?=\s|$)/i.exec(trimmed);
  if (codexExeMatch?.[1] && !/(?:^|\s)--[a-z]/i.test(codexExeMatch[1])) {
    return {
      execToken: codexExeMatch[1],
      argsText: trimmed.slice(codexExeMatch[1].length).trim(),
    };
  }
  const exeMatch = /^(.+?\.exe)(?=\s|$)/i.exec(trimmed);
  if (exeMatch?.[1]) {
    return {
      execToken: exeMatch[1],
      argsText: trimmed.slice(exeMatch[1].length).trim(),
    };
  }
  const space = trimmed.search(/\s/);
  if (space < 0) return { execToken: trimmed, argsText: "" };
  return {
    execToken: trimmed.slice(0, space),
    argsText: trimmed.slice(space + 1).trim(),
  };
}

function tokenizeArgs(argsText: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < argsText.length) {
    while (i < argsText.length && /\s/.test(argsText[i]!)) i++;
    if (i >= argsText.length) break;
    let token = "";
    let quote: '"' | "'" | null = null;
    while (i < argsText.length) {
      const ch = argsText[i]!;
      if (ch === "\\") {
        let bs = 0;
        while (i + bs < argsText.length && argsText[i + bs] === "\\") bs += 1;
        if (i + bs < argsText.length && argsText[i + bs] === '"' && quote !== "'") {
          token += "\\".repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            token += '"';
          } else {
            quote = quote === '"' ? null : '"';
          }
          i += bs + 1;
          continue;
        }
        token += "\\".repeat(bs);
        i += bs;
        continue;
      }
      if (quote) {
        if (ch === quote) {
          quote = null;
          i++;
          continue;
        }
        token += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      // Single quotes inside a Windows path (O'Brien) are literal, not
      // delimiters that can hide the next --type switch.
      if (ch === "'" && (!token || (token.startsWith("-") && token.indexOf("=") === token.length - 1))) {
        const close = argsText.indexOf("'", i + 1);
        if (close > i && (close + 1 === argsText.length || /\s/.test(argsText[close + 1]!))) {
          quote = ch;
          i++;
          continue;
        }
      }
      if (/\s/.test(ch)) break;
      token += ch;
      i++;
    }
    tokens.push(token);
  }
  return tokens;
}

function isCodexCliExecutablePath(candidate: string): boolean {
  const normalized = candidate.trim().replace(/\\/g, "/").toLowerCase();
  if (!normalized) return false;
  return CODEX_CLI_EXEC_PATTERNS.some((pattern) => pattern.test(normalized));
}

function inspectCodexArgs(argsOrText: string | readonly string[]): {
  isChildType: boolean;
  firstPositional: string | null;
  hasCliFlag: boolean;
} {
  const tokens = typeof argsOrText === "string"
    ? (argsOrText ? tokenizeArgs(argsOrText) : [])
    : [...argsOrText];
  if (tokens.length === 0) {
    return { isChildType: false, firstPositional: null, hasCliFlag: false };
  }
  let isChildType = false;
  let firstPositional: string | null = null;
  let hasCliFlag = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i]!;
    if (!raw) continue;
    if (raw === "--") break;
    if (raw.startsWith("-")) {
      const eq = raw.indexOf("=");
      const flag = eq > 0 ? raw.slice(0, eq) : raw;
      const lowerFlag = flag.toLowerCase();
      const hasNextValue = eq < 0 && i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-");
      if (lowerFlag === "--type") {
        isChildType = true;
        if (hasNextValue) i += 1;
        continue;
      }
      if (flag.startsWith("--")) {
        if (CODEX_CLI_LONG_FLAGS.has(lowerFlag)) {
          hasCliFlag = true;
          if (hasNextValue && CODEX_CLI_VALUE_FLAGS.has(lowerFlag)) i += 1;
        } else if (hasNextValue && DESKTOP_VALUE_FLAGS.has(lowerFlag)) {
          i += 1;
        }
      } else if (CODEX_CLI_SHORT_FLAGS.has(flag)) {
        hasCliFlag = true;
        if (hasNextValue) i += 1;
      }
      continue;
    }
    if (firstPositional === null) {
      firstPositional = raw.toLowerCase();
    }
  }
  return { isChildType, firstPositional, hasCliFlag };
}

export function looksLikeCodexMain(
  commandLine: string,
  name: string,
  exePath = "",
  argv?: readonly string[],
): boolean {
  const hay = `${name} ${exePath} ${commandLine}`;
  if (!/\b(ChatGPT|Codex)\.exe\b/i.test(hay) && !/\b(ChatGPT|Codex)\b/i.test(hay)) {
    return false;
  }
  const hasArgv = Array.isArray(argv) && argv.length > 0;
  const { execToken, argsText } = hasArgv
    ? { execToken: argv[0] ?? "", argsText: "" }
    : splitExecutableAndArgs(commandLine, exePath);
  const argsInfo = hasArgv ? inspectCodexArgs(argv.slice(1)) : inspectCodexArgs(argsText);
  if (argsInfo.isChildType) return false;
  if (argsInfo.firstPositional === "app-server") return false;
  const resolvedExec = exePath || execToken;
  if (/\\resources\\/i.test(resolvedExec) || /\/resources\//i.test(resolvedExec)) {
    return false;
  }
  // Standalone Codex CLI binaries (e.g. AppData\Local\OpenAI\Codex\bin\<hash>\codex.exe)
  // share the codex.exe process name with desktop builds and must not be mistaken for
  // the Electron desktop host. Inspect only the executable path and explicit CLI args,
  // never arbitrary path segments in user directories or desktop launch arguments.
  const baseName = path.win32.basename(resolvedExec || name);
  if (/^codex(?:\.exe)?$/i.test(baseName)) {
    if (
      (exePath && isCodexCliExecutablePath(exePath)) ||
      (execToken && isCodexCliExecutablePath(execToken))
    ) {
      return false;
    }
    if (
      argsInfo.hasCliFlag ||
      (argsInfo.firstPositional !== null && CODEX_CLI_SUBCOMMANDS.has(argsInfo.firstPositional))
    ) {
      return false;
    }
  }
  return true;
}

export function codexInstallCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === "linux") {
    return [
      "/usr/lib/chatgpt/ChatGPT",
      "/opt/ChatGPT/ChatGPT",
      "/opt/chatgpt/ChatGPT",
      "/usr/lib/codex/Codex",
      "/opt/Codex/Codex",
      path.posix.join(home, ".local", "share", "chatgpt", "ChatGPT"),
      path.posix.join(home, ".local", "opt", "ChatGPT", "ChatGPT"),
    ];
  }
  if (platform !== "win32") return [];
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const relatives = [
    ["Programs", "ChatGPT", "ChatGPT.exe"],
    ["Programs", "chatgpt", "ChatGPT.exe"],
    ["Programs", "Codex", "Codex.exe"],
    ["Programs", "codex", "Codex.exe"],
    ["OpenAI", "ChatGPT", "ChatGPT.exe"],
    ["OpenAI", "Codex", "Codex.exe"],
  ];
  const out: string[] = [];
  for (const root of [local, pf, pf86]) {
    for (const rel of relatives) {
      out.push(path.join(root, ...rel));
    }
  }
  return out;
}

export function findCodexExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  for (const candidate of codexInstallCandidates(env, platform)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function parseAppxCodexInstallLocations(stdout: string): string[] {
  return [...new Set(
    String(stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => path.win32.isAbsolute(line)),
  )];
}

export async function findPackagedCodexExecutable(
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (platform !== "win32") return null;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | ForEach-Object { $_.InstallLocation }",
      ],
      { windowsHide: true, timeout: 12_000, maxBuffer: 1024 * 1024 },
    );
    for (const installLocation of parseAppxCodexInstallLocations(stdout)) {
      const executable = path.win32.join(installLocation, "app", "ChatGPT.exe");
      if (fs.existsSync(executable)) return executable;
    }
  } catch {
    /* package absent or AppX query unavailable */
  }
  return null;
}

async function scanWindowsCodexProcesses(): Promise<CodexProcess[]> {
  if (process.platform !== "win32") return [];
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    "Get-CimInstance Win32_Process | ForEach-Object {",
    "$cmd=[string]$_.CommandLine;",
    "$name=[string]$_.Name;",
    "$path=[string]$_.ExecutablePath;",
    "$created=0;",
    "try{$created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}catch{};",
    "if($name -notmatch '^(ChatGPT|Codex)\\.exe$'){return};",
    "if($cmd -match '\\s--type='){return};",
    "if($path -match '\\\\resources\\\\'){return};",
    "$o=@{pid=$_.ProcessId;name=$name;exe=$path;cmd=$cmd;created=$created};",
    "($o | ConvertTo-Json -Compress -Depth 3)",
    "}",
  ].join(" ");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        windowsHide: true,
        timeout: 12_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const found: CodexProcess[] = [];
    for (const line of String(stdout ?? "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let row: {
        pid?: unknown;
        name?: unknown;
        exe?: unknown;
        cmd?: unknown;
        created?: unknown;
      };
      try {
        row = JSON.parse(trimmed) as typeof row;
      } catch {
        continue;
      }
      const commandLine = typeof row.cmd === "string" ? row.cmd : "";
      const name = typeof row.name === "string" ? row.name : "ChatGPT.exe";
      const executablePath = typeof row.exe === "string" ? row.exe : "";
      if (!looksLikeCodexMain(commandLine, name, executablePath)) continue;
      const flags = parseRemoteDebuggingFlags(commandLine);
      found.push({
        pid: Number(row.pid) || 0,
        name,
        executablePath,
        commandLine,
        port: flags.port,
        createdAtMs:
          Number.isFinite(Number(row.created)) && Number(row.created) > 0
            ? Number(row.created)
            : null,
      });
    }
    return found;
  } catch {
    return [];
  }
}

/** Resolve known desktop installations; the standalone CLI is also named codex. */
function canonicalLinuxExecutable(executable: string): string {
  try { return fs.realpathSync(executable); }
  catch { return path.posix.normalize(executable); }
}

/** /proc counterpart of the Win32_Process scan: trusted desktop binaries only. */
export function scanLinuxCodexProcesses(): CodexProcess[] {
  const desktopImages = new Set(codexInstallCandidates(process.env, "linux").map(canonicalLinuxExecutable));
  const rows = listLinuxProcesses((row) => row.executablePath !== "" &&
    desktopImages.has(canonicalLinuxExecutable(row.executablePath)));
  return selectLinuxMainProcesses(rows, (row) =>
    looksLikeCodexMain(
      row.commandLine,
      path.posix.basename(row.executablePath),
      row.executablePath,
      row.argv,
    ),
  ).map((row) => ({
    pid: row.pid,
    name: path.posix.basename(row.executablePath),
    executablePath: row.executablePath,
    commandLine: row.commandLine,
    port: parseRemoteDebuggingFlags(row.commandLine).port,
    createdAtMs: row.createdAtMs,
  }));
}

export async function listCodexProcesses(): Promise<CodexProcess[]> {
  if (process.platform === "linux") return scanLinuxCodexProcesses();
  return scanWindowsCodexProcesses();
}

/**
 * Stop one exact Linux main process (PID + creation time) and wait for it to
 * exit: a relaunch while the old instance is alive would just hand its
 * arguments to the singleton and drop the CDP flags.
 */
export async function stopLinuxCodexProcess(
  proc: CodexProcess,
  graceful: boolean,
  timeoutMs = 8_000,
): Promise<boolean> {
  if (!proc.pid || proc.pid <= 0) return false;
  if (!signalLinuxProcess(proc.pid, graceful ? "SIGTERM" : "SIGKILL", proc.createdAtMs)) {
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!readLinuxProcess(proc.pid)) return true;
    await delay(100);
  }
  signalLinuxProcess(proc.pid, "SIGKILL", proc.createdAtMs);
  await delay(250);
  return !readLinuxProcess(proc.pid);
}

export function parseExecutableFromProcess(proc: CodexProcess | undefined): string | null {
  if (!proc) return null;
  if (proc.executablePath && fs.existsSync(proc.executablePath)) {
    return proc.executablePath;
  }
  const quoted = proc.commandLine.match(/^"([^"]+\.exe)"/i);
  if (quoted?.[1] && fs.existsSync(quoted[1])) return quoted[1];
  return null;
}
