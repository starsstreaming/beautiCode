import crypto from "node:crypto";
import fs from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const VERSION_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const NODE_EXE_RE = /^node(?:-v[\d.]+(?:-[a-f0-9]+)?)?(?:\.exe)?$/i;
const POWERSHELL_EXE_RE = /^(?:powershell|pwsh)(?:\.exe)?$/i;
const POSIX_SH_RE = /^(?:sh|dash|bash)$/i;
const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--diagnostic-dir",
  "--redirect-warnings",
  "--heapsnapshot-signal",
  "--title",
  "--max-old-space-size",
  "--inspect-port",
  "--cpu-prof-dir",
  "--heap-prof-dir",
  "--input-type",
  "--test-name-pattern",
]);
const NODE_NON_SCRIPT_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
  "-i",
  "--interactive",
  "-v",
  "--version",
  "-h",
  "--help",
]);
const PID_REUSE_CLOCK_SKEW_MS = 5_000;
const FRESH_PARTIAL_LOCK_MS = 10_000;
const UPGRADE_LOCK_STALE_MS = 30_000;
const PENDING_HANDOFF_MS = 8_000;
const CREATED_AT_MATCH_TOLERANCE_MS = 5;
const LINUX_CLOCK_TICKS_PER_SECOND = 100;
const WINDOWS_CIM_TIMEOUT_MS = 12_000;
const WINDOWS_KILL_TIMEOUT_MS = 10_000;
const MANAGED_SCRIPT_BASENAMES = new Set([
  "codex-watchdog.mjs",
  "watch-host.mjs",
  "start-watch.ps1",
  "launcher.ps1",
  "launcher.sh",
]);

function isWindowsStylePath(value, platform = process.platform) {
  return platform === "win32" || /^[a-z]:[\\/]/i.test(String(value ?? ""));
}

function normalizeComparablePath(value, platform = process.platform) {
  let raw = String(value ?? "").trim();
  if (!raw) return "";
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw) return "";
  const winStyle = isWindowsStylePath(raw, platform);
  const resolved = winStyle
    ? path.win32.normalize(raw).replaceAll("\\", "/")
    : path.posix.normalize(raw.replaceAll("\\", "/"));
  const stripped = resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
  return winStyle ? stripped.toLowerCase() : stripped;
}

function normalizeRootPath(root, platform = process.platform) {
  const raw = String(root ?? "").trim();
  if (!raw) return "";
  const winStyle = isWindowsStylePath(raw, platform);
  const resolved = winStyle ? path.win32.resolve(raw) : path.posix.resolve(raw.replaceAll("\\", "/"));
  return normalizeComparablePath(resolved, platform);
}

/**
 * Parse a Windows/POSIX command line into tokens, preserving Windows backslashes
 * and tracking whether each token was quoted.
 */
export function tokenizeCommandLine(commandLine) {
  const input = String(commandLine ?? "");
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i += 1;
    if (i >= input.length) break;
    let value = "";
    let quoted = false;
    while (i < input.length && !/\s/.test(input[i])) {
      const ch = input[i];
      if (ch === '"') {
        quoted = true;
        i += 1;
        while (i < input.length && input[i] !== '"') {
          if (input[i] === "\\" && input[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          value += input[i];
          i += 1;
        }
        if (i < input.length && input[i] === '"') i += 1;
      } else if (ch === "'" && value.length === 0) {
        // Only treat single quote as a quoting delimiter when it starts a token
        // and has a matching closing quote at a token boundary; literal
        // apostrophes inside unquoted paths (e.g. /tmp/O'Brien/...) stay intact.
        const close = input.indexOf("'", i + 1);
        if (close > i && (close + 1 === input.length || /\s/.test(input[close + 1]))) {
          quoted = true;
          value += input.slice(i + 1, close);
          i = close + 1;
        } else {
          value += ch;
          i += 1;
        }
      } else {
        value += ch;
        i += 1;
      }
    }
    if (value || quoted) tokens.push({ value, quoted });
  }
  return tokens;
}

function basenameAny(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function configuredNodeExecutables(roots = [], env = process.env, platform = process.platform) {
  const paths = new Set();
  const names = new Set();
  const add = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    const norm = normalizeComparablePath(candidate, platform);
    if (norm) paths.add(norm);
    const base = basenameAny(candidate);
    if (base) names.add(isWindowsStylePath(candidate, platform) ? base.toLowerCase() : base);
  };
  add(env?.BEAUTICODE_NODE_PATH);
  for (const root of normalizeRootList(roots)) {
    try {
      const raw = readFileSync(path.join(root, "node-source.json"), "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed?.path === "string") add(parsed.path);
    } catch { /* optional */ }
  }
  return { paths, names };
}

function classifyInterpreterName(exe, extraNodes = null, platform = process.platform) {
  const base = basenameAny(exe);
  if (NODE_EXE_RE.test(base)) return "node";
  if (POWERSHELL_EXE_RE.test(base)) return "powershell";
  if (POSIX_SH_RE.test(base)) return "sh";
  if (extraNodes && (extraNodes.paths.size > 0 || extraNodes.names.size > 0)) {
    const norm = normalizeComparablePath(exe, platform);
    if (norm && extraNodes.paths.has(norm)) return "node";
    const key = isWindowsStylePath(exe, platform) ? base.toLowerCase() : base;
    if (key && extraNodes.names.has(key)) return "node";
  }
  return null;
}

function consumeExecutableTokens(tokens, executablePath = "", extraNodes = null, platform = process.platform) {
  if (!tokens.length) return null;
  const firstKind = classifyInterpreterName(tokens[0].value, extraNodes, platform);
  if (firstKind) {
    return { kind: firstKind, exe: tokens[0].value, rest: tokens.slice(1) };
  }
  // Handle unquoted Windows paths with spaces like: C:\Program Files\nodejs\node.exe script.mjs
  if (!tokens[0].quoted && /^[a-z]:[\\/]/i.test(tokens[0].value)) {
    let combined = tokens[0].value;
    for (let i = 1; i < Math.min(tokens.length, 8); i += 1) {
      if (tokens[i].quoted) break;
      combined += ` ${tokens[i].value}`;
      const kind = classifyInterpreterName(combined, extraNodes, platform);
      if (kind) {
        return { kind, exe: combined, rest: tokens.slice(i + 1) };
      }
    }
  }
  const hintedKind = classifyInterpreterName(executablePath, extraNodes, platform);
  if (hintedKind) {
    return { kind: hintedKind, exe: executablePath, rest: tokens.slice(1) };
  }
  return null;
}

function readScriptToken(args, startIndex, extensions) {
  const first = args[startIndex];
  if (!first) return null;
  const matchesExt = (value) =>
    extensions.some((ext) => value.toLowerCase().endsWith(ext));
  if (first.quoted || matchesExt(first.value)) {
    return { script: first.value, nextIndex: startIndex + 1 };
  }
  // Support unquoted paths with spaces ending in an expected script extension.
  if (/^[a-z]:[\\/]|^\//i.test(first.value)) {
    let combined = first.value;
    for (let i = startIndex + 1; i < Math.min(args.length, startIndex + 10); i += 1) {
      if (args[i].quoted) break;
      combined += ` ${args[i].value}`;
      if (matchesExt(combined)) {
        return { script: combined, nextIndex: i + 1 };
      }
    }
  }
  return { script: first.value, nextIndex: startIndex + 1 };
}

function extractExecutedEntrypoint(commandLine, executablePath = "", opts = {}) {
  const tokens = Array.isArray(opts.argv) && opts.argv.length > 0
    ? opts.argv.map((value) => ({ value: String(value), quoted: true }))
    : tokenizeCommandLine(commandLine);
  const parsed = consumeExecutableTokens(tokens, executablePath, opts.extraNodes ?? null, opts.platform);
  if (!parsed) return null;
  const { kind, rest } = parsed;

  if (kind === "node") {
    let i = 0;
    while (i < rest.length) {
      const arg = rest[i].value;
      if (arg === "--") {
        i += 1;
        break;
      }
      if (NODE_NON_SCRIPT_FLAGS.has(arg)) return null;
      if (NODE_VALUE_FLAGS.has(arg)) {
        i += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
    const found = readScriptToken(rest, i, [".mjs", ".js", ".cjs"]);
    if (!found) return null;
    const trailing = rest.slice(found.nextIndex).map((item) => item.value);
    return { kind, script: found.script, args: trailing };
  }

  if (kind === "powershell") {
    for (let i = 0; i < rest.length; i += 1) {
      const lower = rest[i].value.toLowerCase();
      if (
        lower === "-command" ||
        lower === "-c" ||
        lower === "-encodedcommand" ||
        lower === "-enc" ||
        lower === "-ec" ||
        lower === "-e"
      ) {
        return null;
      }
      if (lower === "-file" || lower === "-f") {
        const found = readScriptToken(rest, i + 1, [".ps1"]);
        if (!found) return null;
        const trailing = rest.slice(found.nextIndex).map((item) => item.value);
        return { kind, script: found.script, args: trailing };
      }
    }
    return null;
  }

  if (kind === "sh") {
    let i = 0;
    while (i < rest.length) {
      const arg = rest[i].value;
      if (arg === "--") {
        i += 1;
        break;
      }
      if (arg === "-c" || /^-[a-z]*c[a-z]*$/i.test(arg)) return null;
      if (arg.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
    const found = readScriptToken(rest, i, [".sh"]);
    if (!found) return null;
    const trailing = rest.slice(found.nextIndex).map((item) => item.value);
    return { kind, script: found.script, args: trailing };
  }

  return null;
}

function isManagedScriptUnderRoots(scriptPath, roots, allowedNames, { allowVersioned = false, platform = process.platform } = {}) {
  const normalizedScript = normalizeComparablePath(scriptPath, platform);
  if (!normalizedScript) return false;
  const names = allowedNames.map((name) =>
    isWindowsStylePath(normalizedScript, platform) ? name.toLowerCase() : name,
  );
  for (const root of roots) {
    const normalizedRoot = normalizeRootPath(root, platform);
    if (!normalizedRoot) continue;
    const prefix = `${normalizedRoot}/`;
    if (!normalizedScript.startsWith(prefix)) continue;
    const relative = normalizedScript.slice(prefix.length);
    if (!relative || relative.includes("..")) continue;
    if (names.includes(relative)) return true;
    if (allowVersioned && relative.startsWith("versions/")) {
      const parts = relative.split("/");
      if (
        parts.length === 3 &&
        VERSION_SEGMENT_RE.test(parts[1]) &&
        parts[1] !== "." &&
        parts[1] !== ".." &&
        names.includes(parts[2])
      ) {
        return true;
      }
    }
  }
  return false;
}

function normalizeRootList(helperHomes) {
  const list = Array.isArray(helperHomes) ? helperHomes : [helperHomes];
  return list.filter((home) => typeof home === "string" && home.trim().length > 0);
}

/**
 * The Codex watcher owns the host-namespaced injector lock.  A lock PID is
 * useful only when it still belongs to this installed helper; Windows can
 * reuse a PID after the old watcher has died.
 */
export function parseCodexLockOwner(raw) {
  try {
    const value = JSON.parse(String(raw));
    const pid = Number(value?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      commandLine: typeof value?.commandLine === "string" ? value.commandLine : "",
      startedAt: typeof value?.startedAt === "string" ? value.startedAt : "",
      nonce: typeof value?.nonce === "string" ? value.nonce : "",
    };
  } catch {
    return null;
  }
}

export function isCodexHelperCommand(commandLine, helperHome, opts = {}) {
  const roots = normalizeRootList(helperHome);
  if (!roots.length) return false;
  const extraNodes = opts.extraNodes ?? configuredNodeExecutables(roots, opts.env, opts.platform);
  const entry = extractExecutedEntrypoint(commandLine, opts.executablePath, {
    argv: opts.argv,
    extraNodes,
    platform: opts.platform,
  });
  if (!entry || entry.kind !== "node") return false;
  return isManagedScriptUnderRoots(
    entry.script,
    roots,
    ["watch-host.mjs", "codex-watchdog.mjs"],
    { allowVersioned: true, platform: opts.platform },
  );
}

export function isCodexGuardianCommand(commandLine, helperHomes, opts = {}) {
  const roots = normalizeRootList(helperHomes);
  if (!roots.length) return false;
  const extraNodes = opts.extraNodes ?? configuredNodeExecutables(roots, opts.env, opts.platform);
  const entry = extractExecutedEntrypoint(commandLine, opts.executablePath, {
    argv: opts.argv,
    extraNodes,
    platform: opts.platform,
  });
  if (!entry) return false;
  if (entry.args.includes("--quick-launch")) return false;
  if (entry.kind === "node") {
    const names = opts.includeWatchHost
      ? ["codex-watchdog.mjs", "watch-host.mjs"]
      : ["codex-watchdog.mjs"];
    return isManagedScriptUnderRoots(entry.script, roots, names, {
      allowVersioned: true,
      platform: opts.platform,
    });
  }
  if (!opts.includeLaunchers) return false;
  if (entry.kind === "powershell") {
    return isManagedScriptUnderRoots(
      entry.script,
      roots,
      ["start-watch.ps1", "launcher.ps1"],
      { allowVersioned: false, platform: opts.platform },
    );
  }
  if (entry.kind === "sh") {
    return isManagedScriptUnderRoots(entry.script, roots, ["launcher.sh"], {
      allowVersioned: false,
      platform: opts.platform,
    });
  }
  return false;
}

export function isCodexManagedProcess(row, helperHomes, opts = {}) {
  const commandLine = String(row?.CommandLine ?? row?.commandLine ?? "");
  const executablePath = String(row?.ExecutablePath ?? row?.executablePath ?? row?.Name ?? row?.name ?? "");
  const argv = Array.isArray(row?.Argv) ? row.Argv : Array.isArray(row?.argv) ? row.argv : undefined;
  return isCodexGuardianCommand(commandLine, helperHomes, {
    includeWatchHost: true,
    includeLaunchers: true,
    executablePath,
    argv,
    platform: opts.platform,
    env: opts.env,
    extraNodes: opts.extraNodes,
  });
}

export function classifyCodexLock(raw, opts = {}) {
  const owner = parseCodexLockOwner(raw);
  if (!owner) return { status: "stale", owner: null };
  const pidAliveFn = opts.pidAlive ?? (() => false);
  let alive;
  try {
    alive = pidAliveFn(owner.pid);
  } catch {
    return { status: "uncertain", owner };
  }
  if (!alive) return { status: "stale", owner };
  const commandLine = opts.commandLine ?? owner.commandLine;
  if (!commandLine || hasUnreadableProcessText(commandLine) || hasUnreadableProcessText(opts.executablePath)) {
    return { status: "uncertain", owner };
  }
  const createdAtMs = Number(opts.createdAtMs);
  const startedAtMs = Date.parse(owner.startedAt);
  if (
    Number.isFinite(createdAtMs) &&
    createdAtMs > 0 &&
    Number.isFinite(startedAtMs) &&
    createdAtMs > startedAtMs + PID_REUSE_CLOCK_SKEW_MS
  ) {
    return { status: "stale", owner };
  }
  if (!isCodexHelperCommand(commandLine, opts.helperHome, { executablePath: opts.executablePath, argv: opts.argv, platform: opts.platform, env: opts.env })) {
    return { status: "stale", owner };
  }
  return { status: "owned", owner };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function linuxArgv(pid, procRoot = "/proc") {
  try {
    return readFileSync(path.join(procRoot, String(Math.trunc(pid)), "cmdline"), "utf8")
      .split("\0")
      .filter(Boolean);
  } catch {
    return [];
  }
}

function linuxCommandLine(pid, procRoot = "/proc") {
  const argv = linuxArgv(pid, procRoot);
  if (!argv.length) return "";
  return argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
}

function hasUnreadableProcessText(value) {
  return typeof value === "string" && value.includes("\uFFFD");
}

export function buildWindowsInspectProcessScript(pid) {
  return [
    "$ErrorActionPreference='Stop'",
    "$OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    `$p=Get-CimInstance Win32_Process -Filter ('ProcessId = ' + ${Math.trunc(pid)})`,
    "if(-not $p){'null'; exit 0}",
    "$created=0; try{$created=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}catch{}",
    "@{ProcessId=[int]$p.ProcessId;Name=[string]$p.Name;ExecutablePath=[string]$p.ExecutablePath;CommandLine=[string]$p.CommandLine;CreatedAtMs=$created} | ConvertTo-Json -Compress",
  ].join("; ");
}

function inspectWindowsProcessByPid(pid) {
  const targetPid = Math.trunc(pid);
  const script = buildWindowsInspectProcessScript(targetPid);
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: WINDOWS_CIM_TIMEOUT_MS, maxBuffer: 512 * 1024 },
  ).trim();
  if (!raw || raw === "null") return { found: false };
  if (hasUnreadableProcessText(raw)) {
    throw new Error("unreadable-process-output");
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Number(parsed.ProcessId) !== targetPid) {
    throw new Error("invalid-process-output");
  }
  const executablePath = String(parsed.ExecutablePath || "");
  const commandLine = String(parsed.CommandLine || "");
  if (hasUnreadableProcessText(executablePath) || hasUnreadableProcessText(commandLine)) {
    throw new Error("unreadable-process-output");
  }
  return {
    found: true,
    pid: Number(parsed.ProcessId),
    name: String(parsed.Name || ""),
    executablePath,
    commandLine,
    createdAtMs: Number(parsed.CreatedAtMs) > 0 ? Number(parsed.CreatedAtMs) : null,
  };
}

export function processCommandLine(pid) {
  if (process.platform === "linux") return linuxCommandLine(pid);
  if (process.platform !== "win32") return "";
  try {
    const info = inspectWindowsProcessByPid(pid);
    return info.found ? info.commandLine : "";
  } catch {
    return "";
  }
}

let cachedLinuxBootTimeMs;

export function parseLinuxProcessCreatedAtMs(statText, procStatText) {
  const bootMatch = /^btime\s+(\d+)$/m.exec(String(procStatText ?? ""));
  if (!bootMatch) return null;
  const bootMs = Number(bootMatch[1]) * 1_000;
  const raw = String(statText ?? "");
  const closeParen = raw.lastIndexOf(")");
  if (closeParen < 0) return null;
  const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
  const startTicks = Number(fields[19]);
  if (!Number.isFinite(bootMs) || !Number.isFinite(startTicks) || startTicks <= 0) return null;
  return Math.round(bootMs + (startTicks * 1_000) / LINUX_CLOCK_TICKS_PER_SECOND);
}

function linuxBootTimeMs(procRoot = "/proc") {
  if (procRoot === "/proc" && cachedLinuxBootTimeMs !== undefined) return cachedLinuxBootTimeMs;
  let value = null;
  try {
    const match = /^btime\s+(\d+)$/m.exec(readFileSync(path.join(procRoot, "stat"), "utf8"));
    value = match ? Number(match[1]) * 1_000 : null;
  } catch {
    value = null;
  }
  if (procRoot === "/proc") cachedLinuxBootTimeMs = value;
  return value;
}

function linuxProcessCreatedAtMs(pid, procRoot = "/proc") {
  try {
    const bootMs = linuxBootTimeMs(procRoot);
    if (bootMs == null) return null;
    const statText = readFileSync(path.join(procRoot, String(Math.trunc(pid)), "stat"), "utf8");
    const closeParen = statText.lastIndexOf(")");
    if (closeParen > 0) {
      const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
      const startTicks = Number(fields[19]);
      if (Number.isFinite(startTicks) && startTicks > 0) {
        return Math.round(bootMs + (startTicks * 1_000) / LINUX_CLOCK_TICKS_PER_SECOND);
      }
    }
  } catch { /* optional */ }
  return null;
}

function defaultInspectProcess(pid, platform = process.platform) {
  if (platform === "linux") {
    const argv = linuxArgv(pid);
    const commandLine = argv.length ? argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ") : "";
    const createdAtMs = linuxProcessCreatedAtMs(pid);
    if (!commandLine) {
      return pidAlive(pid) ? { found: true, pid, commandLine: "", executablePath: "", argv, createdAtMs } : { found: false };
    }
    return { found: true, pid, commandLine, executablePath: argv[0] || "", argv, createdAtMs };
  }
  if (platform === "win32") {
    return inspectWindowsProcessByPid(pid);
  }
  return { found: true, pid, commandLine: "", executablePath: "", createdAtMs: null };
}

/**
 * Inspect guardian.lock without mutating it.
 * Distinguishes absent, stale (reclaimable), owned (live guardian),
 * fresh-partial (another guardian is creating it), and uncertain (fail closed).
 */
export async function inspectCodexGuardianLock(lockPath, helperHomes, probes = {}) {
  if (!isCodexNamespaceLock(lockPath, "guardian.lock")) {
    return { status: "invalid-path", owner: null, raw: "" };
  }
  let raw;
  try {
    raw = await fs.readFile(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "absent", owner: null, raw: "" };
    return { status: "uncertain", reason: "lock-read-failed", owner: null, raw: "" };
  }
  const now = probes.now ?? Date.now;
  const freshPartialMs = probes.freshPartialMs ?? FRESH_PARTIAL_LOCK_MS;
  const owner = parseCodexLockOwner(raw);
  if (!owner) {
    const info = await fs.stat(lockPath).catch(() => null);
    if (!info) return { status: "uncertain", reason: "lock-stat-failed", owner: null, raw };
    if (now() - info.mtimeMs < freshPartialMs) {
      return { status: "fresh-partial", reason: "fresh-partial-lock", owner: null, raw };
    }
    return { status: "stale", reason: "stale-partial-lock", owner: null, raw };
  }

  const aliveFn = probes.pidAlive ?? pidAlive;
  let alive;
  try {
    alive = aliveFn(owner.pid);
  } catch {
    return { status: "uncertain", reason: "liveness-probe-failed", owner, raw };
  }
  if (!alive) {
    return { status: "stale", reason: "pid-dead", owner, raw };
  }

  let commandLine = "";
  let executablePath = "";
  let argv;
  let createdAtMs = null;
  try {
    if (typeof probes.inspectProcess === "function") {
      const inspected = await probes.inspectProcess(owner.pid);
      if (inspected === null || inspected?.found === false) {
        return { status: "stale", reason: "pid-dead", owner, raw };
      }
      commandLine = String(inspected?.commandLine ?? inspected?.CommandLine ?? "");
      executablePath = String(inspected?.executablePath ?? inspected?.ExecutablePath ?? inspected?.name ?? inspected?.Name ?? "");
      if (Array.isArray(inspected?.argv ?? inspected?.Argv)) {
        argv = inspected.argv ?? inspected.Argv;
      }
      const created = Number(inspected?.createdAtMs ?? inspected?.CreatedAtMs);
      createdAtMs = Number.isFinite(created) && created > 0 ? created : null;
    } else if (typeof probes.commandLine === "function") {
      commandLine = String(await probes.commandLine(owner.pid) ?? "");
      if (typeof probes.createdAtMs === "function") {
        const created = Number(await probes.createdAtMs(owner.pid));
        createdAtMs = Number.isFinite(created) && created > 0 ? created : null;
      }
    } else {
      const inspected = defaultInspectProcess(owner.pid);
      if (!inspected.found) return { status: "stale", reason: "pid-dead", owner, raw };
      commandLine = inspected.commandLine;
      executablePath = inspected.executablePath;
      argv = inspected.argv;
      createdAtMs = inspected.createdAtMs;
    }
  } catch {
    return { status: "uncertain", reason: "process-probe-failed", owner, raw };
  }

  if (!commandLine) {
    return { status: "uncertain", reason: "command-unavailable", owner, raw };
  }
  if (hasUnreadableProcessText(commandLine) || hasUnreadableProcessText(executablePath)) {
    return { status: "uncertain", reason: "command-unreadable", owner, raw };
  }

  const startedAtMs = Date.parse(owner.startedAt);
  if (
    createdAtMs != null &&
    Number.isFinite(startedAtMs) &&
    createdAtMs > startedAtMs + PID_REUSE_CLOCK_SKEW_MS
  ) {
    return { status: "stale", reason: "pid-reused-created-after-lock", owner, raw };
  }

  if (
    !isCodexGuardianCommand(commandLine, helperHomes, {
      executablePath,
      argv,
      platform: probes.platform,
      env: probes.env,
    })
  ) {
    return { status: "stale", reason: "pid-reused-unrelated", owner, raw };
  }

  return { status: "owned", reason: "guardian-alive", owner, raw };
}

/**
 * Reclaim only the Codex host namespace lock.  The rename is conditional on
 * the bytes staying unchanged, so a concurrently starting helper is never
 * deleted.  A quarantined file is removed only after the comparison succeeds.
 */
export async function recoverStaleCodexLock(lockPath, helperHome, probes = {}) {
  if (!isCodexNamespaceLock(lockPath)) return false;
  let raw;
  try {
    raw = await fs.readFile(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  const now = probes.now ?? Date.now;
  const freshPartialMs = probes.freshPartialMs ?? FRESH_PARTIAL_LOCK_MS;
  const owner = parseCodexLockOwner(raw);
  if (!owner) {
    const info = await fs.stat(lockPath).catch(() => null);
    if (!info || now() - info.mtimeMs < freshPartialMs) return false;
    return quarantineUnchanged(lockPath, raw);
  }
  const aliveFn = probes.pidAlive ?? pidAlive;
  let alive;
  try {
    alive = aliveFn(owner.pid);
  } catch {
    return false;
  }
  if (!alive) return quarantineUnchanged(lockPath, raw);

  let commandLine = "";
  let executablePath = "";
  let createdAtMs = null;
  try {
    if (typeof probes.inspectProcess === "function") {
      const inspected = await probes.inspectProcess(owner.pid);
      if (inspected === null || inspected?.found === false) {
        return quarantineUnchanged(lockPath, raw);
      }
      commandLine = String(inspected?.commandLine ?? inspected?.CommandLine ?? "");
      executablePath = String(inspected?.executablePath ?? inspected?.ExecutablePath ?? "");
      const created = Number(inspected?.createdAtMs ?? inspected?.CreatedAtMs);
      createdAtMs = Number.isFinite(created) && created > 0 ? created : null;
    } else if (typeof probes.commandLine === "function") {
      commandLine = String(await probes.commandLine(owner.pid) ?? "");
    } else {
      const inspected = defaultInspectProcess(owner.pid);
      if (!inspected.found) return quarantineUnchanged(lockPath, raw);
      commandLine = inspected.commandLine;
      executablePath = inspected.executablePath;
      createdAtMs = inspected.createdAtMs;
    }
  } catch {
    return false;
  }

  const state = classifyCodexLock(raw, {
    helperHome,
    pidAlive: () => true,
    commandLine,
    executablePath,
    argv: probes.argv,
    createdAtMs,
    platform: probes.platform,
    env: probes.env,
  });
  if (state.status !== "stale") return false;

  return quarantineUnchanged(lockPath, raw);
}

/** A reused PID is safe to reclaim only when its actual command is unrelated. */
export async function recoverStaleCodexGuardianLock(lockPath, helperHomes, probes = {}) {
  const inspected = await inspectCodexGuardianLock(lockPath, helperHomes, probes);
  if (inspected.status !== "stale") return false;
  return quarantineUnchanged(lockPath, inspected.raw);
}

async function quarantineUnchanged(lockPath, raw) {
  const quarantine = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fs.rename(lockPath, quarantine);
    const moved = await fs.readFile(quarantine, "utf8").catch(() => "");
    if (moved !== raw) {
      await fs.rename(quarantine, lockPath).catch(() => {});
      return false;
    }
    await fs.rm(quarantine, { force: true });
    return true;
  } catch {
    await fs.rm(quarantine, { force: true }).catch(() => {});
    return false;
  }
}

export function shouldRestartCodexHelper({ stopping = false } = {}) {
  return !stopping;
}

/** Same-user node/sh processes from /proc, shaped like Win32_Process rows. */
function linuxNodeProcessRows() {
  const entries = readdirSync("/proc");
  const rows = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const argv = linuxArgv(pid);
    if (!argv.length) continue;
    const command = argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
    rows.push({
      ProcessId: pid,
      ExecutablePath: argv[0] || "",
      CommandLine: command,
      Argv: argv,
      CreatedAtMs: linuxProcessCreatedAtMs(pid),
    });
  }
  return rows;
}

export function buildWindowsGuardianProcessRowsScript(extraNames = []) {
  const safeExtras = [...new Set(
    (Array.isArray(extraNames) ? extraNames : [])
      .map((name) => String(name || "").trim().replace(/\.exe$/i, ""))
      .filter((name) => name && /^[A-Za-z0-9._-]+$/.test(name) && !NODE_EXE_RE.test(name) && !POWERSHELL_EXE_RE.test(name)),
  )].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const extraAlt = safeExtras.length ? `|${safeExtras.join("|")}` : "";
  return [
    "$ErrorActionPreference='Stop'",
    "$OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    `$p=Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(node(-v[0-9.]+(-[0-9a-f]+)?)?|powershell|pwsh${extraAlt})(\\.exe)?$' }`,
    "@($p | ForEach-Object { $c=0; try{$c=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}catch{}; @{ProcessId=[int]$_.ProcessId;Name=[string]$_.Name;ExecutablePath=[string]$_.ExecutablePath;CommandLine=[string]$_.CommandLine;CreatedAtMs=$c} }) | ConvertTo-Json -Compress",
  ].join("; ");
}

function windowsGuardianProcessRows(roots = [], env = process.env) {
  const extraNodes = configuredNodeExecutables(roots, env, "win32");
  const script = buildWindowsGuardianProcessRowsScript([...extraNodes.names]);
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: WINDOWS_CIM_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    },
  ).trim();
  if (!raw) return [];
  if (!raw.startsWith("[") && !raw.startsWith("{")) {
    throw new Error("invalid-process-enumeration");
  }
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function defaultListProcessRows(platform = process.platform, roots = [], env = process.env) {
  if (platform === "linux") return linuxNodeProcessRows();
  if (platform === "win32") return windowsGuardianProcessRows(roots, env);
  return [];
}

function normalizeProcessRow(row) {
  const pid = Number(row?.ProcessId ?? row?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const createdRaw = Number(row?.CreatedAtMs ?? row?.createdAtMs);
  const argv = Array.isArray(row?.Argv) ? row.Argv : Array.isArray(row?.argv) ? row.argv : undefined;
  return {
    pid,
    name: String(row?.Name ?? row?.name ?? ""),
    executablePath: String(row?.ExecutablePath ?? row?.executablePath ?? ""),
    commandLine: String(row?.CommandLine ?? row?.commandLine ?? ""),
    ...(argv ? { argv } : {}),
    createdAtMs: Number.isFinite(createdRaw) && createdRaw > 0 ? createdRaw : null,
  };
}

function managedRootsFor(helperHome, stableHostRoot, extraRoots = []) {
  const roots = [helperHome, stableHostRoot, ...extraRoots].filter(Boolean);
  const home = String(helperHome || "");
  if (home) {
    const legacyRuntime = path.join(path.dirname(path.resolve(home)), "runtime", path.basename(path.resolve(home)));
    roots.push(legacyRuntime);
  }
  return [...new Set(roots)];
}

function isUnreadableAmbiguousRow(row, extraNodes, platform) {
  if (!hasUnreadableProcessText(row.commandLine) && !hasUnreadableProcessText(row.executablePath)) {
    return false;
  }
  // If we can unambiguously identify a clean non-Codex script path (only data
  // arguments contain U+FFFD), do not let an unrelated process block Codex.
  if (!hasUnreadableProcessText(row.executablePath)) {
    const entry = extractExecutedEntrypoint(row.commandLine, row.executablePath, {
      argv: row.argv,
      extraNodes,
      platform,
    });
    if (
      entry?.script &&
      !hasUnreadableProcessText(entry.script) &&
      !MANAGED_SCRIPT_BASENAMES.has(basenameAny(entry.script).toLowerCase())
    ) {
      return false;
    }
  }
  return true;
}

function filterManagedGuardianRows(rows, roots, { platform = process.platform, env = process.env, excludePids = new Set([process.pid]) } = {}) {
  const list = Array.isArray(rows) ? rows : rows ? [rows] : [];
  const extraNodes = configuredNodeExecutables(roots, env, platform);
  const matched = [];
  for (const rawRow of list) {
    const row = normalizeProcessRow(rawRow);
    if (!row || excludePids.has(row.pid)) continue;
    if (isCodexManagedProcess(row, roots, { platform, env, extraNodes })) {
      if (hasUnreadableProcessText(row.commandLine) || hasUnreadableProcessText(row.executablePath)) {
        throw new Error("unreadable-process-enumeration");
      }
      matched.push(row);
      continue;
    }
    if (isUnreadableAmbiguousRow(row, extraNodes, platform)) {
      throw new Error("unreadable-process-enumeration");
    }
  }
  return matched;
}

function createdAtMatches(expected, actual) {
  return (
    Number.isFinite(expected) &&
    expected > 0 &&
    Number.isFinite(actual) &&
    actual > 0 &&
    Math.abs(actual - expected) <= CREATED_AT_MATCH_TOLERANCE_MS
  );
}

/**
 * Build a Windows PowerShell CIM command that re-verifies ProcessId,
 * CreationDate generation and exact CommandLine before terminating.
 */
export function buildWindowsVerifiedTerminateScript(row) {
  const pid = Math.trunc(Number(row?.pid));
  const createdAtMs = Math.trunc(Number(row?.createdAtMs));
  const cmdBase64 = Buffer.from(String(row?.commandLine ?? ""), "utf8").toString("base64");
  return [
    "$ErrorActionPreference='Stop'",
    "$OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    `$p=Get-CimInstance Win32_Process -Filter ('ProcessId = ' + ${pid})`,
    "if(-not $p){'not-found'; exit 0}",
    "$c=0; try{$c=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}catch{}",
    `$expectedCmd=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${cmdBase64}'))`,
    `if($c -le 0 -or [Math]::Abs($c - ${createdAtMs}) -gt ${CREATED_AT_MATCH_TOLERANCE_MS} -or [string]$p.CommandLine -ne $expectedCmd){'identity-mismatch'; exit 0}`,
    "$r=Invoke-CimMethod -InputObject $p -MethodName Terminate",
    "if($null -eq $r){'terminate-failed'; exit 0}",
    "if([int]$r.ReturnValue -eq 0 -or [int]$r.ReturnValue -eq 2){'terminated'}else{'terminate-failed'}",
  ].join("; ");
}

function defaultKillManagedProcess(row, roots, platform = process.platform, env = process.env) {
  if (!row || !Number.isInteger(row.pid) || row.pid <= 0 || row.createdAtMs == null) {
    return { status: "unverified" };
  }
  if (!isCodexManagedProcess(row, roots, { platform, env })) {
    return { status: "identity-mismatch" };
  }
  if (platform === "win32") {
    const script = buildWindowsVerifiedTerminateScript(row);
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { encoding: "utf8", windowsHide: true, timeout: WINDOWS_KILL_TIMEOUT_MS, maxBuffer: 256 * 1024 },
    ).trim();
    if (out === "terminated") return { status: "terminated" };
    if (out === "not-found") return { status: "not-found" };
    if (out === "identity-mismatch") return { status: "identity-mismatch" };
    return { status: "failed" };
  }
  if (platform === "linux") {
    const live = defaultInspectProcess(row.pid, "linux");
    if (!live || live.found === false) return { status: "not-found" };
    if (live.createdAtMs == null) return { status: "unverified" };
    if (
      !createdAtMatches(row.createdAtMs, live.createdAtMs) ||
      !isCodexManagedProcess(live, roots, { platform: "linux", env })
    ) {
      return { status: "identity-mismatch" };
    }
    try {
      process.kill(row.pid, "SIGTERM");
      return { status: "terminated" };
    } catch (error) {
      if (error?.code === "ESRCH") return { status: "not-found" };
      throw error;
    }
  }
  return { status: "unverified" };
}

async function verifyRowIdentityBeforeKill(row, roots, { platform, env = process.env, inspectProcess }) {
  if (!row || row.createdAtMs == null) {
    return { status: "uncertain", reason: "process-identity-unverified" };
  }
  if (!isCodexManagedProcess(row, roots, { platform, env })) {
    return { status: "mismatch", reason: "entrypoint-not-managed" };
  }
  if (typeof inspectProcess !== "function") {
    return { status: "verified" };
  }
  let live;
  try {
    live = await inspectProcess(row.pid);
  } catch {
    return { status: "uncertain", reason: "process-identity-unverified" };
  }
  if (live === null || live?.found === false) {
    return { status: "gone", reason: "process-exited" };
  }
  const liveCreatedRaw = Number(live?.createdAtMs ?? live?.CreatedAtMs);
  const liveCreatedAtMs = Number.isFinite(liveCreatedRaw) && liveCreatedRaw > 0 ? liveCreatedRaw : null;
  if (liveCreatedAtMs == null) {
    return { status: "uncertain", reason: "process-identity-unverified" };
  }
  const liveArgv = Array.isArray(live?.argv ?? live?.Argv) ? (live.argv ?? live.Argv) : undefined;
  const liveRow = {
    pid: row.pid,
    name: String(live?.name ?? live?.Name ?? row.name ?? ""),
    executablePath: String(live?.executablePath ?? live?.ExecutablePath ?? row.executablePath ?? ""),
    commandLine: String(live?.commandLine ?? live?.CommandLine ?? ""),
    ...(liveArgv ? { argv: liveArgv } : {}),
    createdAtMs: liveCreatedAtMs,
  };
  if (
    !liveRow.commandLine ||
    hasUnreadableProcessText(liveRow.commandLine) ||
    hasUnreadableProcessText(liveRow.executablePath)
  ) {
    return { status: "uncertain", reason: "process-identity-unverified" };
  }
  if (
    !createdAtMatches(row.createdAtMs, liveCreatedAtMs) ||
    !isCodexManagedProcess(liveRow, roots, { platform, env })
  ) {
    return { status: "mismatch", reason: "pid-reused-before-kill" };
  }
  return { status: "verified" };
}

/**
 * Stop only verified installed beautiCode guardian processes, never Codex or
 * unrelated tools that merely mention our paths as data arguments.
 * Processes without a verifiable creation generation are never terminated.
 */
export function stopInstalledCodexGuardians(helperHome, stableHostRoot, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform !== "win32" && platform !== "linux") return 0;
  const roots = managedRootsFor(helperHome, stableHostRoot, opts.extraRoots);
  const listProcesses = opts.listProcesses ?? (() => defaultListProcessRows(platform, roots, env));
  const useCustomKill = typeof opts.killProcess === "function";
  const killProcess = opts.killProcess ?? ((_pid, row) => defaultKillManagedProcess(row, roots, platform, env));
  const excludePids = new Set(opts.excludePids ?? [process.pid]);
  let rows;
  try {
    rows = listProcesses();
  } catch {
    return 0;
  }
  let matched;
  try {
    matched = filterManagedGuardianRows(rows, roots, { platform, env, excludePids });
  } catch {
    return 0;
  }
  let stopped = 0;
  for (const row of matched) {
    if (row.createdAtMs == null) continue;
    try {
      const outcome = killProcess(row.pid, row);
      if (useCustomKill || outcome?.status === "terminated") {
        stopped += 1;
      }
    } catch {
      /* already stopped */
    }
  }
  return stopped;
}

/**
 * Stop managed guardians and verify via clean re-enumeration that every
 * matched instance has actually exited before returning "stopped".
 * Distinguishes:
 *   - "stopped": confirmed 0 managed guardians remain
 *   - "still-running": one or more managed guardians remained past timeout
 *   - "uncertain": enumeration or pre-termination identity verification failed
 */
export async function stopInstalledCodexGuardiansVerified(helperHome, stableHostRoot, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform !== "win32" && platform !== "linux") {
    return { status: "stopped", reason: "unsupported-platform", stoppedPids: [], remaining: [] };
  }
  const roots = managedRootsFor(helperHome, stableHostRoot, opts.extraRoots);
  const listProcesses = opts.listProcesses ?? (() => defaultListProcessRows(platform, roots, env));
  const killProcess = opts.killProcess ?? ((_pid, row) => defaultKillManagedProcess(row, roots, platform, env));
  const inspectProcess =
    typeof opts.inspectProcess === "function"
      ? opts.inspectProcess
      : (!opts.listProcesses && !opts.killProcess ? (pid) => defaultInspectProcess(pid, platform) : null);
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = Math.max(0, opts.timeoutMs ?? 6_000);
  const pollIntervalMs = Math.max(1, opts.pollIntervalMs ?? 200);
  const excludePids = new Set(opts.excludePids ?? [process.pid]);
  const deadline = now() + timeoutMs;
  const handledKeys = new Set();
  const stoppedPids = [];

  const scan = async () => {
    try {
      const rows = await listProcesses();
      if (!Array.isArray(rows)) {
        return { ok: false, reason: "enumeration-invalid" };
      }
      return {
        ok: true,
        matched: filterManagedGuardianRows(rows, roots, { platform, env, excludePids }),
      };
    } catch {
      return { ok: false, reason: "enumeration-failed" };
    }
  };

  while (true) {
    const pass = await scan();
    if (!pass.ok) {
      return { status: "uncertain", reason: pass.reason, stoppedPids, remaining: [] };
    }
    if (pass.matched.length === 0) {
      return { status: "stopped", reason: "exited", stoppedPids, remaining: [] };
    }
    for (const row of pass.matched) {
      if (row.createdAtMs == null) {
        return {
          status: "uncertain",
          reason: "process-identity-unverified",
          stoppedPids,
          remaining: pass.matched,
        };
      }
      const identity = `${row.pid}:${row.createdAtMs}`;
      if (!handledKeys.has(identity)) {
        const verified = await verifyRowIdentityBeforeKill(row, roots, { platform, env, inspectProcess });
        if (verified.status === "uncertain") {
          return {
            status: "uncertain",
            reason: verified.reason,
            stoppedPids,
            remaining: pass.matched,
          };
        }
        handledKeys.add(identity);
        if (verified.status === "gone" || verified.status === "mismatch") {
          continue;
        }
        stoppedPids.push(row.pid);
        try {
          const outcome = await killProcess(row.pid, row);
          if (outcome && outcome.status === "unverified") {
            return {
              status: "uncertain",
              reason: "process-identity-unverified",
              stoppedPids,
              remaining: pass.matched,
            };
          }
        } catch (error) {
          if (error?.code !== "ESRCH") {
            /* keep polling until deadline; if it stays alive we fail closed */
          }
        }
      }
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }

  const finalPass = await scan();
  if (!finalPass.ok) {
    return { status: "uncertain", reason: finalPass.reason, stoppedPids, remaining: [] };
  }
  if (finalPass.matched.length === 0) {
    return { status: "stopped", reason: "exited", stoppedPids, remaining: [] };
  }
  return {
    status: "still-running",
    reason: "stop-timeout",
    stoppedPids,
    remaining: finalPass.matched,
  };
}

export async function acquireUpgradeLock(lockPath, { now = Date.now, pidAlive: aliveFn = pidAlive, staleMs = UPGRADE_LOCK_STALE_MS } = {}) {
  const resolved = path.resolve(lockPath);
  const reclaimPath = `${resolved}.reclaim`;
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const owner = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    startedAt: new Date(now()).toISOString(),
  };

  const tryCreateExclusive = async () => {
    let handle;
    let created = false;
    try {
      handle = await fs.open(resolved, "wx", 0o600);
      created = true;
      await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
      await handle.close();
      return {
        nonce: owner.nonce,
        async release() {
          try {
            const raw = await fs.readFile(resolved, "utf8");
            if (parseCodexLockOwner(raw)?.nonce === owner.nonce) {
              await fs.rm(resolved, { force: true });
            }
          } catch {
            /* already released */
          }
        },
      };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (created) {
        await fs.rm(resolved, { force: true }).catch(() => {});
      }
      if (error?.code !== "EEXIST") throw error;
      return null;
    }
  };

  const isConfirmedStale = (raw, stat) => {
    if (now() - stat.mtimeMs < staleMs) return false;
    const existing = parseCodexLockOwner(raw);
    if (existing) {
      let alive = true;
      try { alive = aliveFn(existing.pid); } catch { return false; }
      if (alive) return false;
    }
    return true;
  };

  const first = await tryCreateExclusive();
  if (first) return first;

  let raw = "";
  let stat = null;
  try {
    [raw, stat] = await Promise.all([fs.readFile(resolved, "utf8"), fs.stat(resolved)]);
  } catch (error) {
    if (error?.code === "ENOENT") return await tryCreateExclusive();
    return null;
  }
  if (!isConfirmedStale(raw, stat)) return null;

  // Serialize stale-lock reclamation through a dedicated .reclaim guard
  // instead of moving upgrade.lock away before comparing its bytes, so a
  // live lease created by another installer is never displaced or overwritten.
  const reclaimOwner = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    startedAt: new Date(now()).toISOString(),
  };
  let reclaimAcquired = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let rHandle;
    let rCreated = false;
    try {
      rHandle = await fs.open(reclaimPath, "wx", 0o600);
      rCreated = true;
      await rHandle.writeFile(`${JSON.stringify(reclaimOwner)}\n`, "utf8");
      await rHandle.close();
      reclaimAcquired = true;
      break;
    } catch (error) {
      await rHandle?.close().catch(() => {});
      if (rCreated) {
        await fs.rm(reclaimPath, { force: true }).catch(() => {});
      }
      if (error?.code !== "EEXIST") return null;
      try {
        const [rRaw, rStat] = await Promise.all([fs.readFile(reclaimPath, "utf8"), fs.stat(reclaimPath)]);
        if (!isConfirmedStale(rRaw, rStat)) return null;
        await fs.rm(reclaimPath, { force: true });
      } catch {
        return null;
      }
    }
  }
  if (!reclaimAcquired) return null;

  const reclaimStartedAt = now();
  try {
    let currentRaw = "";
    let currentStat = null;
    try {
      [currentRaw, currentStat] = await Promise.all([fs.readFile(resolved, "utf8"), fs.stat(resolved)]);
    } catch (error) {
      if (error?.code === "ENOENT") return await tryCreateExclusive();
      return null;
    }
    if (currentRaw !== raw || !isConfirmedStale(currentRaw, currentStat)) {
      return null;
    }
    if (now() - reclaimStartedAt >= staleMs / 2) return null;
    await fs.rm(resolved, { force: true });
    return await tryCreateExclusive();
  } finally {
    try {
      const check = await fs.readFile(reclaimPath, "utf8");
      if (parseCodexLockOwner(check)?.nonce === reclaimOwner.nonce) {
        await fs.rm(reclaimPath, { force: true });
      }
    } catch {
      /* already released */
    }
  }
}

async function readPendingHandoff(filePath) {
  if (!filePath) return null;
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const startedAtMs = Number(parsed?.startedAtMs);
    const expiresAtMs = Number(parsed?.expiresAtMs);
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(expiresAtMs)) return null;
    return { startedAtMs, expiresAtMs, nonce: String(parsed?.nonce || "") };
  } catch {
    return null;
  }
}

async function writePendingHandoff(filePath, { now, windowMs }) {
  if (!filePath || windowMs <= 0) return null;
  const startedAtMs = now();
  const payload = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    startedAtMs,
    expiresAtMs: startedAtMs + windowMs,
  };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  await fs.writeFile(temp, `${JSON.stringify(payload)}\n`, "utf8");
  await fs.rename(temp, filePath).catch(async (error) => {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  });
  return payload;
}

/**
 * Atomic upgrade handoff:
 *   1. Serialize concurrent upgrades via upgrade.lock.
 *   2. Check guardian.lock and pending startup handoff BEFORE terminating anything.
 *   3. Stop old managed guardians with generation+entrypoint verification and confirm exit.
 *   4. Reclaim only confirmed-stale locks, refusing live/fresh-partial/uncertain leases.
 *   5. Re-verify zero running guardians & record bounded startup handoff before launching.
 */
export async function handoffCodexGuardian(opts) {
  const {
    helperHome,
    stableHostRoot = helperHome,
    extraRoots = [],
    namespaceLock,
    guardianLock,
    upgradeLock = guardianLock ? path.join(path.dirname(guardianLock), "upgrade.lock") : null,
    handoffStatePath = guardianLock ? path.join(path.dirname(guardianLock), "handoff.json") : null,
    pendingHandoffMs = PENDING_HANDOFF_MS,
    activateRuntime,
    startGuardian,
    timeoutMs = 4_000,
    pollIntervalMs = 200,
    platform = process.platform,
    env = process.env,
    now = Date.now,
    sleep,
    listProcesses,
    killProcess,
    excludePids,
    pidAlive: aliveFn,
    inspectProcess,
    commandLine,
    createdAtMs,
    freshPartialMs,
  } = opts;

  const roots = managedRootsFor(helperHome, stableHostRoot, extraRoots);
  const lockProbes = {
    now,
    platform,
    env,
    ...(aliveFn ? { pidAlive: aliveFn } : {}),
    ...(inspectProcess ? { inspectProcess } : {}),
    ...(commandLine ? { commandLine } : {}),
    ...(createdAtMs ? { createdAtMs } : {}),
    ...(freshPartialMs != null ? { freshPartialMs } : {}),
  };

  let upgradeLease = null;
  if (upgradeLock) {
    upgradeLease = await acquireUpgradeLock(upgradeLock, {
      now,
      pidAlive: aliveFn ?? pidAlive,
    });
    if (!upgradeLease) {
      return {
        started: false,
        status: "blocked",
        reason: "upgrade-in-progress",
        stoppedPids: [],
        remaining: [],
      };
    }
  }

  try {
    // Pre-stop lock & pending-start check: never kill processes while another
    // guardian is actively creating its lease or still booting from a recent handoff.
    if (guardianLock) {
      const preLease = await inspectCodexGuardianLock(guardianLock, roots, lockProbes);
      if (preLease.status === "fresh-partial" || preLease.status === "uncertain" || preLease.status === "invalid-path") {
        return {
          started: false,
          status: "uncertain",
          reason: preLease.reason || preLease.status,
          owner: preLease.owner,
          stoppedPids: [],
          remaining: [],
        };
      }
      if (handoffStatePath) {
        const pending = await readPendingHandoff(handoffStatePath);
        if (pending) {
          if (preLease.status === "absent" && now() < pending.expiresAtMs) {
            return {
              started: false,
              status: "blocked",
              reason: "guardian-starting",
              stoppedPids: [],
              remaining: [],
            };
          }
          // Guardian either acquired its lease ("owned") or the boot window expired.
          await fs.rm(handoffStatePath, { force: true }).catch(() => {});
        }
      }
    }

    const stopResult = await stopInstalledCodexGuardiansVerified(helperHome, stableHostRoot, {
      extraRoots,
      timeoutMs,
      pollIntervalMs,
      platform,
      env,
      now,
      sleep,
      listProcesses,
      killProcess,
      inspectProcess,
      excludePids,
    });
    if (stopResult.status !== "stopped") {
      return {
        started: false,
        status: stopResult.status,
        reason: stopResult.reason,
        stoppedPids: stopResult.stoppedPids,
        remaining: stopResult.remaining,
      };
    }

    if (namespaceLock) {
      await recoverStaleCodexLock(namespaceLock, roots, lockProbes).catch(() => false);
    }

    if (guardianLock) {
      const leaseState = await inspectCodexGuardianLock(guardianLock, roots, lockProbes);
      if (leaseState.status === "owned") {
        return {
          started: false,
          status: "still-running",
          reason: "guardian-lease-owned",
          owner: leaseState.owner,
          stoppedPids: stopResult.stoppedPids,
          remaining: [],
        };
      }
      if (leaseState.status === "fresh-partial" || leaseState.status === "uncertain" || leaseState.status === "invalid-path") {
        return {
          started: false,
          status: "uncertain",
          reason: leaseState.reason || leaseState.status,
          owner: leaseState.owner,
          stoppedPids: stopResult.stoppedPids,
          remaining: [],
        };
      }
      if (leaseState.status === "stale") {
        const reclaimed = await quarantineUnchanged(guardianLock, leaseState.raw);
        if (!reclaimed) {
          const after = await inspectCodexGuardianLock(guardianLock, roots, lockProbes);
          if (after.status !== "absent") {
            return {
              started: false,
              status: after.status === "owned" ? "still-running" : "uncertain",
              reason: after.reason || "guardian-lock-changed",
              owner: after.owner,
              stoppedPids: stopResult.stoppedPids,
              remaining: [],
            };
          }
        }
      }
    }

    // Final pre-launch verification: ensure no competing guardian appeared while
    // reclaiming stale locks, and fail closed if enumeration breaks.
    const recheck = await stopInstalledCodexGuardiansVerified(helperHome, stableHostRoot, {
      extraRoots,
      timeoutMs: 0,
      pollIntervalMs,
      platform,
      env,
      now,
      sleep,
      listProcesses,
      inspectProcess,
      killProcess: () => {
        throw new Error("unexpected kill during pre-launch recheck");
      },
      excludePids,
    });
    if (recheck.status !== "stopped") {
      return {
        started: false,
        status: recheck.status,
        reason: recheck.status === "still-running" ? "guardian-reappeared" : recheck.reason,
        stoppedPids: stopResult.stoppedPids,
        remaining: recheck.remaining,
      };
    }

    if (typeof activateRuntime === "function") {
      await activateRuntime();
    }

    const writtenHandoff = await writePendingHandoff(handoffStatePath, {
      now,
      windowMs: pendingHandoffMs,
    });
    try {
      await startGuardian();
    } catch (error) {
      if (writtenHandoff && handoffStatePath) {
        await fs.rm(handoffStatePath, { force: true }).catch(() => {});
      }
      throw error;
    }
    return {
      started: true,
      status: "started",
      reason: "ok",
      stoppedPids: stopResult.stoppedPids,
      remaining: [],
    };
  } finally {
    await upgradeLease?.release();
  }
}

function isCodexNamespaceLock(lockPath, name = "injector.lock") {
  const resolved = path.resolve(String(lockPath ?? ""));
  const namespace = path.dirname(resolved);
  return (
    path.basename(resolved).toLowerCase() === name &&
    path.basename(namespace).toLowerCase() === "codex" &&
    path.basename(path.dirname(namespace)).toLowerCase() === "hosts"
  );
}
