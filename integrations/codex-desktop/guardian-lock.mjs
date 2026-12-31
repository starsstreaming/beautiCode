import { PID_REUSE_CLOCK_SKEW_MS, FRESH_PARTIAL_LOCK_MS, LINUX_CLOCK_TICKS_PER_SECOND, WINDOWS_CIM_TIMEOUT_MS, parseCodexLockOwner, hasUnverifiedCodexInterpreter, isCodexHelperCommand, isCodexGuardianCommand } from "./guardian-command.mjs";
import fs from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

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
  const command = { executablePath: opts.executablePath, argv: opts.argv, platform: opts.platform, env: opts.env };
  if (!isCodexHelperCommand(commandLine, opts.helperHome, command)) {
    const uncertain = hasUnverifiedCodexInterpreter(commandLine, opts.helperHome, { ...command, includeWatchHost: true });
    return { status: uncertain ? "uncertain" : "stale", owner };
  }
  return { status: "owned", owner };
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export function linuxArgv(pid, procRoot = "/proc") {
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

export function hasUnreadableProcessText(value) {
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
  if (raw === "null") return { found: false };
  if (hasUnreadableProcessText(raw)) {
    throw new Error("unreadable-process-output");
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Number(parsed.ProcessId) !== targetPid) {
    throw new Error("invalid-process-output");
  }
  if (typeof parsed.CommandLine !== "string" || !parsed.CommandLine.trim() ||
      typeof parsed.ExecutablePath !== "string") {
    throw new Error("invalid-process-output");
  }
  const executablePath = parsed.ExecutablePath;
  const commandLine = parsed.CommandLine;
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

export function linuxProcessCreatedAtMs(pid, procRoot = "/proc") {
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

export function defaultInspectProcess(pid, platform = process.platform) {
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
  if (probes.expectedGuardian && (!Number.isFinite(startedAtMs) || !Number.isFinite(createdAtMs))) {
    return { status: "uncertain", reason: "guardian-generation-unavailable", owner, raw };
  }
  if (
    createdAtMs != null &&
    Number.isFinite(startedAtMs) &&
    createdAtMs > startedAtMs + PID_REUSE_CLOCK_SKEW_MS
  ) {
    return { status: "stale", reason: "pid-reused-created-after-lock", owner, raw };
  }

  const command = { executablePath, argv, platform: probes.platform, env: probes.env, expectedGuardian: probes.expectedGuardian };
  if (!isCodexGuardianCommand(commandLine, helperHomes, command)) {
    if (probes.expectedGuardian) return { status: "uncertain", reason: "guardian-version-mismatch", owner, raw };
    if (hasUnverifiedCodexInterpreter(commandLine, helperHomes, command)) {
      return { status: "uncertain", reason: "guardian-interpreter-unverified", owner, raw };
    }
    return { status: "stale", reason: "pid-reused-unrelated", owner, raw };
  }

  return { status: "owned", reason: "guardian-alive", owner, raw };
}

/** A stale observation can only be removed under the shared core lease guard. */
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
    return removeObservedLock(lockPath, raw);
  }
  const aliveFn = probes.pidAlive ?? pidAlive;
  let alive;
  try {
    alive = aliveFn(owner.pid);
  } catch {
    return false;
  }
  if (!alive) return removeObservedLock(lockPath, raw);

  let commandLine = "";
  let executablePath = "";
  let createdAtMs = null;
  let argv = probes.argv;
  try {
    if (typeof probes.inspectProcess === "function") {
      const inspected = await probes.inspectProcess(owner.pid);
      if (inspected === null || inspected?.found === false) {
        return removeObservedLock(lockPath, raw);
      }
      commandLine = String(inspected?.commandLine ?? inspected?.CommandLine ?? "");
      executablePath = String(inspected?.executablePath ?? inspected?.ExecutablePath ?? "");
      if (Array.isArray(inspected?.argv ?? inspected?.Argv)) argv = inspected.argv ?? inspected.Argv;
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
      if (!inspected.found) return removeObservedLock(lockPath, raw);
      commandLine = inspected.commandLine;
      executablePath = inspected.executablePath;
      createdAtMs = inspected.createdAtMs;
      argv = inspected.argv ?? argv;
    }
  } catch {
    return false;
  }

  const state = classifyCodexLock(raw, {
    helperHome,
    pidAlive: () => true,
    commandLine,
    executablePath,
    argv,
    createdAtMs,
    platform: probes.platform,
    env: probes.env,
  });
  if (state.status !== "stale") return false;

  return removeObservedLock(lockPath, raw);
}

/** A reused PID is safe to reclaim only when its actual command is unrelated. */
export async function recoverStaleCodexGuardianLock(lockPath, helperHomes, probes = {}) {
  const inspected = await inspectCodexGuardianLock(lockPath, helperHomes, probes);
  if (inspected.status !== "stale") return false;
  return removeObservedLock(lockPath, inspected.raw);
}

export async function lockCore() {
  const vendor = new URL("./vendor/core/file-lock.js", import.meta.url);
  return import(existsSync(vendor) ? vendor.href : new URL("../../packages/core/dist/file-lock.js", import.meta.url).href);
}

export async function removeObservedLock(lockPath, raw) {
  const { removeStaleLockIfUnchanged } = await lockCore();
  // Older packaged cores cannot conditionally unlink the observed owner.
  // Keep its record rather than falling back to an unconditional removal.
  if (typeof removeStaleLockIfUnchanged !== "function") return false;
  return removeStaleLockIfUnchanged(lockPath, raw);
}

export function shouldRestartCodexHelper({ stopping = false } = {}) {
  return !stopping;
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
