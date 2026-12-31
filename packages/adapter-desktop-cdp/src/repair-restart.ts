import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { signalLinuxProcess } from "@beauticode/core";
import { discoverDesktopCdp } from "./cdp.js";
import { buildDesktopLaunchCommand, launchDesktopWithCdp, listDesktopProcesses, originalDesktopArguments, pickAvailableDesktopPort } from "./launch.js";
import { DEFAULT_DESKTOP_CDP_POLL_INTERVAL_MS, MAX_REPAIR_REPLACEMENT_GENERATIONS, classifyDesktopStartupProcess, isValidFreshReplacement, extractDesktopProfileIdentity, processIdentity, readableProcess, readRepairSnapshot, type DesktopRepairOperations, type DesktopRepairResult } from "./repair-snapshot.js";
import type { DesktopCdpEndpoint, DesktopCdpHostSpec, DesktopEnsureLog, DesktopProcess } from "./types.js";

const execFileAsync = promisify(execFile);

function defaultRepairOperations(
  spec: DesktopCdpHostSpec,
): DesktopRepairOperations {
  const runPowerShellForProcess = async (
    processInfo: DesktopProcess,
    action: "close" | "force",
  ): Promise<boolean> => {
    const pid = Math.trunc(processInfo.pid);
    const createdAtMs = Math.trunc(processInfo.createdAtMs ?? 0);
    if (pid < 1 || createdAtMs < 1) return false;
    const script = [
      "$ErrorActionPreference='SilentlyContinue';",
      `$p=Get-CimInstance Win32_Process -Filter \"ProcessId=${pid}\";`,
      `if(-not $p){exit 1};$created=0;try{$created=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()}catch{};`,
      `if($created -ne ${createdAtMs}){exit 2};`,
      action === "close"
        ? "$proc=Get-Process -Id " + pid + " -ErrorAction SilentlyContinue;if($proc -and $proc.MainWindowHandle -ne 0){[void]$proc.CloseMainWindow();exit 0};exit 3;"
        : `taskkill.exe /PID ${pid} /T /F | Out-Null;if($LASTEXITCODE -eq 0){exit 0};exit 4;`,
    ].join("");
    try {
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
        { windowsHide: true, timeout: action === "close" ? 2_000 : 3_000 },
      );
      return true;
    } catch {
      return false;
    }
  };
  // Linux: SIGTERM is Electron's graceful quit; SIGKILL is the force path.
  // Both re-check the creation time so a recycled PID is never signalled.
  const signalForProcess = async (
    processInfo: DesktopProcess,
    action: "close" | "force",
  ): Promise<boolean> =>
    processInfo.createdAtMs != null &&
    signalLinuxProcess(
      Math.trunc(processInfo.pid),
      action === "close" ? "SIGTERM" : "SIGKILL",
      processInfo.createdAtMs,
    );
  const stop = process.platform === "linux" ? signalForProcess : runPowerShellForProcess;
  return {
    listProcesses: () => listDesktopProcesses(spec, true),
    executableIdentity: file => {
      try {
        const stat = fs.statSync(file, { bigint: true });
        return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":") : null;
      } catch { return null; }
    },
    restore: (file, args) => launchDesktopWithCdp(file, null, args),
    terminate: (processInfo) => stop(processInfo, "close"),
    forceTerminate: (processInfo) => stop(processInfo, "force"),
    pickPort: () => pickAvailableDesktopPort(spec),
    launch: (executable, port, originalArguments) =>
      launchDesktopWithCdp(executable, port, originalArguments),
    waitForCdp: (hostSpec, ports, timeoutMs) =>
      waitForDesktopCdp(hostSpec, ports, timeoutMs),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    exists: (file) => fs.existsSync(file),
  };
}

/**
 * Repair one stable host process as a transaction. The transaction owns all
 * fresh no-CDP generations that appear while the old process is being torn
 * down. It returns after launching the verified executable; CDP verification
 * continues asynchronously so a slow renderer cannot block later start events.
 */
export async function repairDesktopProcess(
  spec: DesktopCdpHostSpec,
  observed: DesktopProcess,
  log?: DesktopEnsureLog,
  injected?: Partial<DesktopRepairOperations>,
): Promise<DesktopRepairResult> {
  if (spec.startupRepair === false) return "deferred";
  const operations = { ...defaultRepairOperations(spec), ...injected };
  const startedAt = operations.now();
  const reportElapsed = (stage: string, result: string) => {
    log?.info(`${spec.displayName} 启动诊断 stage=${stage} elapsedMs=${Math.max(0, operations.now() - startedAt)} result=${result}`);
  };
  if (operations.signal?.aborted) return "deferred";
  if (!readableProcess(observed)) return "failed";
  const live = await readRepairSnapshot(operations);
  if (!live) return "failed";
  const exact = live.find((row) => row.pid === observed.pid);
  if (!exact || processIdentity(exact) !== processIdentity(observed)) {
    return "deferred";
  }
  if (classifyDesktopStartupProcess(exact, operations.now()) !== "repair-now") {
    return "deferred";
  }
  if (live.some((row) => processIdentity(row) !== processIdentity(exact))) {
    log?.warn(`${spec.displayName} 已有主进程，跳过自动重启。`);
    return "deferred";
  }
  const profile = extractDesktopProfileIdentity(exact.commandLine, exact.executablePath, !exact.argv, exact.argv);
  if (!profile.valid || profile.isChildType) return "deferred";
  const executable = exact.executablePath;
  const originalArgs = exact.argv?.slice(1) ?? originalDesktopArguments(exact.commandLine, executable);
  // A source profile we cannot re-serialize is a preflight refusal, not
  // a launch error after we have already terminated the user's client.
  try {
    buildDesktopLaunchCommand(executable, spec.defaultPort, originalArgs);
  } catch {
    return "deferred";
  }
  if (!operations.exists(executable)) return "failed";
  const image = operations.executableIdentity?.(executable);
  if (!image && !injected?.exists) return "deferred";
  const port = await operations.pickPort();
  // Do not begin a restart after shutdown. Once the original was terminated,
  // finish that transaction so the user is not left without their client.
  if (operations.signal?.aborted) return "deferred";
  reportElapsed("fresh-process-validated", "repair-started");
  log?.warn(
    `${spec.displayName} 新主进程 ${exact.pid} 未带 CDP，立即使用 :${port} 修复性重启。`,
  );
  const killed = new Set<string>();
  const gracefulAt = new Map<string, number>();
  const forceAttempted = new Set<string>();
  let current = exact;
  const restartDelayMs = Math.min(
    10_000,
    Math.max(0, Math.trunc(spec.restartDelayMs ?? 0)),
  );
  const deadline = startedAt + 10_000 + restartDelayMs;
  // Only compensate a confirmed stop. Never extend the repair budget,
  // signal another process or add a debugging port during compensation.
  let stopped = false;
  const expired = async (): Promise<DesktopRepairResult> => {
    if (!stopped || !image || !operations.restore || !operations.executableIdentity) return "failed";
    const until = operations.now() + restartDelayMs + 6000;
    try {
      const before = await readRepairSnapshot(operations);
      if (!before || before.length || operations.now() >= until) return "failed";
      await operations.sleep(Math.max(100, restartDelayMs));
      if (operations.now() >= until) return "failed";
      const after = await readRepairSnapshot(operations);
      if (!after || after.length || operations.executableIdentity(executable) !== image ||
          operations.now() >= until) return "failed";
      await operations.restore(executable, originalArgs);
      reportElapsed("restore-original", "started-without-cdp");
    } catch { reportElapsed("restore-original", "failed"); }
    return "failed";
  };
  const isOverBudget = () => operations.now() >= deadline;
  const canStartAction = () => operations.now() < deadline;
  if (!canStartAction()) {
    log?.warn(`${spec.displayName} 启动修复前置检测已超出总预算，中止自动重启。`);
    reportElapsed("budget-exceeded", "aborted");
    return expired();
  }
  let emptySnapshots = 0;
  const confirmSnapshot = async () => {
    let rows = await readRepairSnapshot(operations);
    if (rows !== undefined || !stopped || !image) return rows;
    for (let retry = 0; retry < 2 && operations.now() + 100 < deadline; retry++) {
      await operations.sleep(100);
      if (isOverBudget()) break;
      rows = await readRepairSnapshot(operations);
      if (rows === null) return null;
      if (rows === undefined) continue;
      if (rows.some(row => !killed.has(processIdentity(row)))) {
        log?.warn(`${spec.displayName} 复查时发现其他实例，保留该实例并取消重启。`);
        return null;
      }
      return rows;
    }
    log?.warn(`${spec.displayName} 停止后无法确认进程状态，未重新启动。请确认后手动打开客户端。`);
    return null;
  };
  let delayApplied = false;
  while (operations.now() < deadline) {
    const currentKey = processIdentity(current);
    if (!killed.has(currentKey)) {
      if (!canStartAction()) {
        log?.warn(`${spec.displayName} 超出启动修复总预算，停止继续终止进程。`);
        reportElapsed("terminate-budget-exceeded", "aborted");
        return expired();
      }
      if (!killed.size && (operations.signal?.aborted ||
          classifyDesktopStartupProcess(current, operations.now()) !== "repair-now")) return "deferred";
      if (image && operations.executableIdentity?.(executable) !== image) return "deferred";
      if (spec.canRepairExecutable?.(current.executablePath) === false) return "deferred";
      // A previous generation cannot authorize following a newly opened window.
      if (!await operations.terminate(current)) return isOverBudget() ? "failed" : "deferred";
      stopped = true;
      killed.add(currentKey);
      gracefulAt.set(currentKey, operations.now());
      if (isOverBudget()) {
        log?.warn(`${spec.displayName} 终止旧进程耗时超出总预算，中止自动重启。`);
        reportElapsed("post-terminate-budget-exceeded", "aborted");
        return expired();
      }
    }
    const rows = await confirmSnapshot();
    if (!rows) return "failed";
    if (isOverBudget()) {
      log?.warn(`${spec.displayName} 枚举进程耗时超出总预算，中止自动重启。`);
      reportElapsed("list-budget-exceeded", "aborted");
      return expired();
    }
    if (rows.some((row) => row.port != null)) {
      log?.warn(`${spec.displayName} 已检测到带 CDP 的主进程，中止自动重启。`);
      reportElapsed("cdp-already-present", "aborted");
      return "failed";
    }
    const untracked = rows.filter((row) => !killed.has(processIdentity(row)));
    if (rows.length > 1 && untracked.length > 0) {
      log?.warn(`${spec.displayName} 原主进程仍在运行且出现多个主进程，无法确认来源，中止自动重启以保护用户会话。`);
      reportElapsed("multiple-main-processes", "aborted");
      return "failed";
    }
    if (untracked.length > 1) {
      log?.warn(`${spec.displayName} 检测到多个主进程，中止自动重启以保护用户会话。`);
      reportElapsed("multiple-main-processes", "aborted");
      return "failed";
    }
    if (untracked.length === 1) {
      const replacement = untracked[0]!;
      if (
        killed.size >= MAX_REPAIR_REPLACEMENT_GENERATIONS ||
        !isValidFreshReplacement(replacement, current, spec, operations.now())
      ) {
        log?.warn(
          `${spec.displayName} 出现不满足新鲜度或身份校验的替代进程 ${replacement.pid}，中止自动重启。`,
        );
        reportElapsed("replacement-rejected", "aborted");
        return "failed";
      }
      current = replacement;
      emptySnapshots = 0;
      delayApplied = false;
      continue;
    }
    if (rows.length > 0) {
      emptySnapshots = 0;
      for (const row of rows) {
        const key = processIdentity(row);
        const closedAt = gracefulAt.get(key);
        if (
          closedAt != null &&
          operations.now() - closedAt >= 500 &&
          !forceAttempted.has(key)
        ) {
          if (!canStartAction()) {
            log?.warn(`${spec.displayName} 超出总预算，跳过强制结束进程并中止重启。`);
            reportElapsed("force-terminate-budget-exceeded", "aborted");
            return expired();
          }
          if (spec.canRepairExecutable?.(row.executablePath) === false) return "deferred";
          if (image && operations.executableIdentity?.(row.executablePath) !== image) return "deferred";
          stopped = (await operations.forceTerminate(row)) || stopped;
          forceAttempted.add(key);
          reportElapsed("force-terminate", "attempted");
          if (isOverBudget()) {
            log?.warn(`${spec.displayName} 强制结束进程耗时超出总预算，中止自动重启。`);
            reportElapsed("post-force-terminate-budget-exceeded", "aborted");
            return expired();
          }
        }
      }
      if (operations.now() + 50 > deadline) {
        reportElapsed("poll-budget-exceeded", "aborted");
        return expired();
      }
      await operations.sleep(50);
      continue;
    }
    emptySnapshots += 1;
    if (emptySnapshots < 2) {
      if (operations.now() + 100 > deadline) {
        reportElapsed("empty-wait-budget-exceeded", "aborted");
        return expired();
      }
      await operations.sleep(100);
      continue;
    }
    // Wait for host-configured restartDelayMs (e.g. Doubao / DoubaoWork
    // single-instance lock release) and confirm no process reappeared before
    // relaunching. Every accepted replacement generation resets delayApplied so
    // the full restartDelayMs + post-delay check is enforced after the LAST
    // generation exits, within the overall transaction deadline.
    if (restartDelayMs > 0 && !delayApplied) {
      if (operations.now() + restartDelayMs > deadline) {
        log?.warn(`${spec.displayName} 剩余重启预算不足以完成单实例锁释放等待，中止自动重启。`);
        reportElapsed("restart-delay-budget-exceeded", "aborted");
        return expired();
      }
      delayApplied = true;
      await operations.sleep(restartDelayMs);
      if (isOverBudget()) {
        log?.warn(`${spec.displayName} 重启等待超时并超出总预算，中止自动重启。`);
        reportElapsed("post-sleep-budget-exceeded", "aborted");
        return expired();
      }
      const afterDelay = await confirmSnapshot();
      if (!afterDelay) return "failed";
      if (isOverBudget()) {
        log?.warn(`${spec.displayName} 延迟复查耗时超出总预算，中止自动重启。`);
        reportElapsed("post-delay-list-budget-exceeded", "aborted");
        return expired();
      }
      if (afterDelay.length > 0) {
        emptySnapshots = 0;
        if (afterDelay.some((row) => row.port != null)) {
          log?.warn(`${spec.displayName} 重启等待期间已出现带 CDP 的主进程，取消重复启动。`);
          reportElapsed("post-delay-cdp-present", "aborted");
          return "failed";
        }
        const postUntracked = afterDelay.filter(
          (row) => !killed.has(processIdentity(row)),
        );
        if (afterDelay.length > 1 && postUntracked.length > 0) {
          log?.warn(`${spec.displayName} 重启等待期间出现多个并发主进程，取消自动重启。`);
          reportElapsed("post-delay-multiple-processes", "aborted");
          return "failed";
        }
        if (postUntracked.length > 1) {
          log?.warn(`${spec.displayName} 重启等待期间出现多个主进程，取消自动重启。`);
          reportElapsed("post-delay-multiple-processes", "aborted");
          return "failed";
        }
        if (postUntracked.length === 1) {
          const replacement = postUntracked[0]!;
          if (
            killed.size >= MAX_REPAIR_REPLACEMENT_GENERATIONS ||
            !isValidFreshReplacement(replacement, current, spec, operations.now())
          ) {
            log?.warn(`${spec.displayName} 重启等待期间出现旧或非受管进程 ${replacement.pid}，取消自动重启。`);
            reportElapsed("post-delay-replacement-rejected", "aborted");
            return "failed";
          }
          current = replacement;
          delayApplied = false;
        } else {
          // A previously terminated process was still visible during the delay;
          // wait for it to exit cleanly and re-run the full restartDelayMs.
          delayApplied = false;
        }
        continue;
      }
    }
    if (isOverBudget()) {
      log?.warn(`${spec.displayName} 准备重启前已超出总预算，取消自动重启。`);
      reportElapsed("launch-budget-exceeded", "aborted");
      return expired();
    }
    if (image && operations.executableIdentity?.(executable) !== image) {
      log?.warn(`${spec.displayName} 程序文件已变更或无法核实，取消启动，请手动打开客户端。`);
      return "failed";
    }
    // Empty snapshots alone cannot distinguish a user quit from our stop.
    if (!stopped) return "deferred";
    if (spec.canRepairExecutable?.(executable) === false) return expired();
    await operations.launch(
      executable,
      port,
      originalArgs,
    );
    reportElapsed("client-relaunched", "awaiting-cdp");
    void operations.waitForCdp(spec, [port], 30_000).then(
      (endpoint) => {
        reportElapsed("cdp-verification", endpoint ? "ready" : "timeout");
        operations.onVerification?.(endpoint);
      },
      () => {
        reportElapsed("cdp-verification", "probe-failed");
        operations.onVerification?.(null);
      },
    );
    return "launched";
  }
  return expired();
}

export async function waitForDesktopCdp(
  spec: DesktopCdpHostSpec,
  ports: readonly number[],
  timeoutMs: number,
  options: {
    discover?: typeof discoverDesktopCdp;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<DesktopCdpEndpoint | null> {
  const discover = options.discover ?? discoverDesktopCdp;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + Math.max(1_000, timeoutMs);
  while (now() < deadline) {
    const found = await discover(spec, ports);
    if (found) return found;
    await sleep(DEFAULT_DESKTOP_CDP_POLL_INTERVAL_MS);
  }
  return null;
}
