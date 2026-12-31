import { NODE_EXE_RE, POWERSHELL_EXE_RE, CREATED_AT_MATCH_TOLERANCE_MS, WINDOWS_CIM_TIMEOUT_MS, WINDOWS_KILL_TIMEOUT_MS, MANAGED_SCRIPT_BASENAMES, basenameAny, classifyInterpreterName, configuredNodeExecutables, extractExecutedEntrypoint, hasUnverifiedCodexInterpreter, isCodexManagedProcess } from "./guardian-command.mjs";
import { inspectCodexGuardianLock, linuxArgv, hasUnreadableProcessText, linuxProcessCreatedAtMs, defaultInspectProcess } from "./guardian-lock.mjs";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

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
      .filter((name) => name && !NODE_EXE_RE.test(name) && !POWERSHELL_EXE_RE.test(name)),
  )].map((name) => name.replaceAll("'", "''").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const extraAlt = safeExtras.length ? `|${safeExtras.join("|")}` : "";
  return [
    "$ErrorActionPreference='Stop'",
    "$OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    `$p=Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(node(-v[0-9.]+(-[0-9a-f]+)?)?|powershell|pwsh${extraAlt})(\\.exe)?$' }`,
    "ConvertTo-Json -Compress -InputObject @($p | ForEach-Object { $c=0; try{$c=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}catch{}; @{ProcessId=[int]$_.ProcessId;Name=[string]$_.Name;ExecutablePath=[string]$_.ExecutablePath;CommandLine=[string]$_.CommandLine;CreatedAtMs=$c} })",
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
  if (!raw.startsWith("[") && !raw.startsWith("{")) {
    throw new Error("invalid-process-enumeration");
  }
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (rows.some(row => !Number.isInteger(row?.ProcessId) || row.ProcessId <= 0 ||
      typeof row.CommandLine !== "string" || typeof row.ExecutablePath !== "string" ||
      typeof row.Name !== "string" || !Number.isFinite(row.CreatedAtMs))) {
    throw new Error("invalid-process-enumeration");
  }
  return rows;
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

export function managedRootsFor(helperHome, stableHostRoot, extraRoots = []) {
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
  // /proc includes every interpreter. Bad data arguments on a known
  // unrelated executable do not make it a possible guardian.
  if (platform === "linux" && path.posix.isAbsolute(row.executablePath) &&
      row.argv?.[0] === row.executablePath && !hasUnreadableProcessText(row.executablePath) &&
      !classifyInterpreterName(row.executablePath, extraNodes, platform)) return false;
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
    if (hasUnverifiedCodexInterpreter(row.commandLine, roots, {
      platform, extraNodes, argv: row.argv, executablePath: row.executablePath, includeWatchHost: true,
    })) {
      throw new Error("process-identity-unverified");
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
    "if($null -ne $r.ReturnValue -and [int]$r.ReturnValue -eq 0){'terminated'}else{'terminate-failed'}",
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
    name: String(live?.name ?? live?.Name ?? ""),
    executablePath: String(live?.executablePath ?? live?.ExecutablePath ?? ""),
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
  if (!createdAtMatches(row.createdAtMs, liveCreatedAtMs)) {
    return { status: "mismatch", reason: "pid-reused-before-kill" };
  }
  if (!isCodexManagedProcess(liveRow, roots, { platform, env })) {
    if (hasUnverifiedCodexInterpreter(liveRow.commandLine, roots, {
      platform, env, argv: liveRow.argv, executablePath: liveRow.executablePath, includeWatchHost: true,
    })) return { status: "uncertain", reason: "process-identity-unverified" };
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
      if ((useCustomKill && outcome == null) || outcome?.status === "terminated") {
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
  const observed = new Map();
  const stoppedPids = [];

  const scan = async () => {
    try {
      const rows = await listProcesses();
      if (!Array.isArray(rows)) {
        return { ok: false, reason: "enumeration-invalid" };
      }
      for (const input of rows) {
        const row = normalizeProcessRow(input);
        if (!row || !observed.has(row.pid)) continue;
        if (row.createdAtMs == null ||
            (createdAtMatches(observed.get(row.pid), row.createdAtMs) && !row.commandLine.trim())) {
          return { ok: false, reason: "process-identity-unverified" };
        }
      }
      const matched = filterManagedGuardianRows(rows, roots, { platform, env, excludePids });
      for (const row of matched) observed.set(row.pid, row.createdAtMs);
      return { ok: true, matched };
    } catch (error) {
      const reason = error?.message === "process-identity-unverified" ? error.message : "enumeration-failed";
      return { ok: false, reason };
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
    if (opts.inspectOnly) {
      return { status: "still-running", reason: "guardian-observed", stoppedPids, remaining: pass.matched };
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
        try {
          const outcome = await killProcess(row.pid, row);
          if (outcome == null || outcome.status === "terminated") {
            stoppedPids.push(row.pid);
            opts.onStopped?.(row);
          }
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

export async function stopManagedGuardians(home, timeoutMs = 6_000) {
  const result = await stopInstalledCodexGuardiansVerified(home, home, { timeoutMs });
  if (result.status !== "stopped") return result;
  // A blank row can be an unrelated process, or the live owner of this
  // installation. Check the lease after stopping, before removing wiring.
  const lock = path.join(home, "..", "hosts", "codex", "guardian.lock");
  const lease = await inspectCodexGuardianLock(lock, managedRootsFor(home, home));
  if (lease.status === "absent" || lease.status === "stale") return result;
  return { ...result, status: lease.status === "owned" ? "still-running" : "uncertain",
    reason: lease.reason || "guardian-lock-unverified" };
}
