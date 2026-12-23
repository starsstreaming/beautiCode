import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const isWinPath = (value) => /^[a-zA-Z]:[\\/]/.test(String(value || ""));
const isWinContext = (context) => (
  context?.platform
    ? context.platform === "win32"
    : (isWinPath(context?.stableHostRoot) || isWinPath(context?.sourceRunner) || isWinPath(context?.pidFile))
);
const normalized = (value, win = true) => (
  win
    ? path.win32.normalize(String(value || "")).toLowerCase()
    : path.posix.normalize(String(value || ""))
);

function spawnFailureDetail(result) {
  if (result?.error?.code) return String(result.error.code);
  if (result?.signal) return `signal ${result.signal}`;
  if (result?.error) return "spawn error";
  return result?.status == null ? "timed out or terminated" : `exit ${result.status}`;
}

/**
 * Inspect a single Windows PID with fail-closed query semantics.
 * Distinguishes confirmed absence (`{ found: false, process: null }`) from
 * query errors (throws).
 */
export function inspectWindowsProcess(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0xffffffff) {
    return { found: false, process: null };
  }
  const spawnSyncFn = deps.spawnSync ?? spawnSync;
  const script = [
    "$ErrorActionPreference='Stop';",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);",
    `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}";`,
    "if(-not $p){Write-Output '__ABSENT__';exit 0};",
    "$created=0;try{$created=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}catch{};",
    "[pscustomobject]@{pid=[int]$p.ProcessId;name=[string]$p.Name;image=[string]$p.ExecutablePath;commandLine=[string]$p.CommandLine;createdAtMs=$created}|ConvertTo-Json -Compress -Depth 3;",
  ].join("");
  const result = spawnSyncFn("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { encoding: "utf8", windowsHide: true, timeout: 8_000 });
  if (!result || result.error || result.signal || result.status !== 0) {
    throw new Error(`无法查询 WorkBuddy 守护进程（${spawnFailureDetail(result)}）。`);
  }
  if (typeof result.stdout !== "string") {
    throw new Error("WorkBuddy 守护进程查询输出格式无效。");
  }
  const text = result.stdout.replace(/^\uFEFF/, "").trim();
  if (text === "__ABSENT__") return { found: false, process: null };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("invalid");
    }
    return { found: true, process: value };
  } catch {
    throw new Error("WorkBuddy 守护进程查询输出格式无效。");
  }
}

/** Read the current PID generation, not merely the existence of a PID file. */
export function readWindowsProcess(pid) {
  try {
    return inspectWindowsProcess(pid).process;
  } catch {
    return null;
  }
}

/** Linux /proc read with the same shape as readWindowsProcess(). */
export function readLinuxProcess(pid, { strict = false } = {}) {
  if (!Number.isInteger(pid) || pid < 1) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const lparen = stat.indexOf("(");
    const rparen = stat.lastIndexOf(")");
    const fields = rparen >= 0 ? stat.slice(rparen + 2).trim().split(/\s+/) : [];
    const btime = Number(/^btime\s+(\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1]);
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    let image = "";
    try { image = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""); } catch { /* unreadable */ }
    return {
      pid,
      state: fields[0] || "",
      name: lparen >= 0 && rparen > lparen ? stat.slice(lparen + 1, rparen) : "",
      image,
      commandLine: argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "),
      // USER_HZ is 100 on every mainstream Linux architecture.
      createdAtMs: Number.isFinite(btime) ? Math.round(btime * 1000 + Number(fields[19]) * 10) : 0,
    };
  } catch (error) {
    if (strict && error.code !== "ENOENT" && error.code !== "ESRCH") {
      throw new Error("无法核实 WorkBuddy 守护进程，已保留记录。");
    }
    return null;
  }
}

export function readGuardianProcess(pid) {
  return process.platform === "linux" ? readLinuxProcess(pid) : readWindowsProcess(pid);
}

export function isManagedWorkBuddyRunner(record, current, context) {
  if (!record || !current || !context || record.schema !== "beauticode.wb-runner/v1") return false;
  if (current.state === "Z" || current.state === "X") return false;
  if (Number(record.pid) !== Number(current.pid)) return false;
  const win = isWinContext(context);
  const sep = win ? "\\" : "/";
  const runnerSuffix = `${sep}scripts${sep}wb-cdp-runner.mjs`;
  const recImage = normalized(record.image, win);
  const curImage = normalized(current.image, win);
  const nodePattern = win ? /\\node(?:\.exe)?$/i : /\/node$/;
  if (recImage !== curImage || !nodePattern.test(curImage)) return false;
  const runner = normalized(record.runner, win);
  const stableRoot = normalized(context.stableHostRoot, win).replace(win ? /\\+$/ : /\/+$/, "");
  const stable = runner.startsWith(`${stableRoot}${sep}`) && runner.endsWith(runnerSuffix);
  const exact = runner === normalized(context.sourceRunner, win);
  const crossDir = Boolean(context.allowCrossDirectoryRunner) &&
    (win ? isWinPath(record.runner) : String(record.runner || "").startsWith("/")) &&
    !String(record.runner || "").split(/[\\/]/).includes("..") &&
    runner.endsWith(runnerSuffix);
  if (!stable && !exact && !crossDir) return false;
  if (normalized(record.pidFile, win) !== normalized(context.pidFile, win)) return false;
  const cmd = normalized(current.commandLine, win);
  if (!cmd.includes(runner) || !/(?:^|\s)--watchdog(?:\s|$)/i.test(cmd)) return false;
  const created = Number(current.createdAtMs);
  if (!Number.isFinite(created) || created <= 0) return false;
  const recCreated = Number(record.createdAtMs);
  if (Number.isFinite(recCreated) && recCreated > 0) {
    return Math.abs(created - recCreated) <= 5_000;
  }
  const started = Number(record.startedAtMs);
  return Number.isFinite(started) && started > 0 && Math.abs(created - started) <= 120_000;
}
