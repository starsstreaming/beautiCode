import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { promisify } from "node:util";
import { StartupRepairChain, signalLinuxProcess } from "@beauticode/core";
import { discoverDesktopCdp, parseRemoteDebuggingFlags } from "./cdp.js";
import { buildDesktopLaunchCommand, buildWindowsDesktopProcessStartScript, isDesktopMainProcess, launchDesktopWithCdp, listDesktopProcesses, originalDesktopArguments, pickAvailableDesktopPort, tokenizeCommandArguments } from "./launch.js";
import type { DesktopCdpEndpoint, DesktopCdpHostSpec, DesktopEnsureLog, DesktopProcess } from "./types.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_DESKTOP_REPAIR_WINDOW_MS = 10_000;
export const DEFAULT_DESKTOP_CDP_POLL_INTERVAL_MS = 150;

export type DesktopStartupDecision =
  | "repair-now"
  | "repair-suppressed"
  | "repair-failed"
  | "wait-for-cdp"
  | "ignore-stale";

export type DesktopRepairResult = "verified" | "launched" | "failed" | "deferred";

export function classifyDesktopStartupProcess(
  processInfo: DesktopProcess,
  nowMs = Date.now(),
  repairWindowMs = DEFAULT_DESKTOP_REPAIR_WINDOW_MS,
): DesktopStartupDecision {
  if (processInfo.port != null) return "wait-for-cdp";
  if (
    processInfo.createdAtMs == null ||
    !Number.isFinite(processInfo.createdAtMs)
  ) {
    return "ignore-stale";
  }
  const ageMs = nowMs - processInfo.createdAtMs;
  return ageMs >= 0 && ageMs < repairWindowMs
    ? "repair-now"
    : "ignore-stale";
}

export interface DesktopRepairContext {
  attemptToken: number;
}

export class DesktopStartupRepairController {
  private readonly handled = new Set<string>();
  private readonly inFlight = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  private lastVerifiedAt = Number.NEGATIVE_INFINITY;
  private readonly repairChain: StartupRepairChain;

  constructor(
    private readonly repair: (
      processInfo: DesktopProcess,
      context: DesktopRepairContext,
    ) => Promise<DesktopRepairResult | void>,
    private readonly now: () => number = Date.now,
    private readonly repairWindowMs = DEFAULT_DESKTOP_REPAIR_WINDOW_MS,
    private readonly repairSuppressionMs = 0,
  ) {
    this.repairChain = new StartupRepairChain(now, repairWindowMs);
  }

  observeSnapshot(rows: readonly DesktopProcess[]): void {
    this.repairChain.observeSnapshot(rows);
  }

  markVerified(attemptToken?: number): boolean {
    if (attemptToken != null) {
      if (!this.repairChain.markVerified(attemptToken)) return false;
      this.lastVerifiedAt = this.now();
      return true;
    }
    this.repairChain.markVerified();
    this.lastVerifiedAt = this.now();
    return true;
  }

  markVerificationFailed(attemptToken?: number): boolean {
    return this.repairChain.markVerificationFailed(attemptToken);
  }

  observe(processInfo: DesktopProcess): Promise<DesktopStartupDecision | "repaired" | "already-handled"> {
    const decision = classifyDesktopStartupProcess(
      processInfo,
      this.now(),
      this.repairWindowMs,
    );
    if (decision !== "repair-now") return Promise.resolve(decision);
    const key = `${processInfo.pid}:${processInfo.createdAtMs}`;
    if (this.handled.has(key) || this.inFlight.has(key)) {
      return Promise.resolve("already-handled");
    }
    const run = async () => {
      this.inFlight.add(key);
      this.handled.add(key);
      let attemptToken: number | undefined;
      try {
        if (
          this.repairSuppressionMs > 0 &&
          this.now() - this.lastVerifiedAt < this.repairSuppressionMs
        ) {
          return "repair-suppressed" as const;
        }
        if (!this.repairChain.claim(processInfo)) {
          return "repair-suppressed" as const;
        }
        attemptToken = this.repairChain.currentToken() ?? undefined;
        const result = (await this.repair(processInfo, { attemptToken: attemptToken ?? 0 })) ?? "verified";
        if (result !== "verified" && result !== "launched") {
          this.repairChain.markFailed(attemptToken);
          return "repair-failed" as const;
        }
        if (result === "verified") this.markVerified(attemptToken);
        else this.repairChain.markLaunched(attemptToken);
        return "repaired" as const;
      } catch (error) {
        this.repairChain.markFailed(attemptToken);
        throw error;
      } finally {
        this.inFlight.delete(key);
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }
}

/**
 * Deduplicates the same process when both a host event and the persistent
 * snapshot monitor report it. A PID is allowed to re-enter after it
 * disappears, while a PID + creation-time pair is only forwarded once.
 */
export class DesktopStartupSnapshotTracker {
  private readonly seen = new Set<string>();
  private readonly pending = new Map<
    string,
    { row: DesktopProcess; samples: number; firstSeenAt: number }
  >();
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly forward: (
      processInfo: DesktopProcess,
    ) => Promise<unknown> | unknown,
    private readonly options: {
      minStableSamples?: number;
      stabilityMs?: number;
      now?: () => number;
    } = {},
  ) {}

  observeSnapshot(rows: readonly DesktopProcess[]): Promise<void> {
    const next = this.chain.then(
      () => this.applySnapshot(rows),
      () => this.applySnapshot(rows),
    );
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  private async applySnapshot(rows: readonly DesktopProcess[]): Promise<void> {
    const now = this.options.now?.() ?? Date.now();
    const minStableSamples = Math.max(
      1,
      Math.trunc(this.options.minStableSamples ?? 2),
    );
    const stabilityMs = Math.max(0, this.options.stabilityMs ?? 0);
    const current = new Set<string>();
    for (const row of rows) {
      const pid = Number(row.pid);
      if (!Number.isInteger(pid) || pid < 1) continue;
      const key = `${pid}:${row.createdAtMs ?? "unknown"}`;
      current.add(key);
      if (this.seen.has(key)) continue;
      const existing = this.pending.get(key);
      const pending = existing ?? { row, samples: 0, firstSeenAt: now };
      pending.row = row;
      pending.samples += 1;
      this.pending.set(key, pending);
      if (
        pending.samples < minStableSamples ||
        now - pending.firstSeenAt < stabilityMs
      ) continue;
      const result = await this.forward(pending.row);
      if (
        result === "repair-deferred"
      ) continue;
      this.seen.add(key);
      this.pending.delete(key);
    }
    for (const key of this.pending.keys()) {
      if (!current.has(key)) this.pending.delete(key);
    }
  }
}

export interface DesktopRepairMonitor {
  close(): void;
}

export interface DesktopRepairOperations {
  signal?: AbortSignal;
  executableIdentity?: (file: string) => string | null;
  restore?: (file: string, args: string | readonly string[]) => Promise<void>;
  listProcesses: () => Promise<DesktopProcess[]>;
  terminate: (processInfo: DesktopProcess) => Promise<boolean>;
  forceTerminate: (processInfo: DesktopProcess) => Promise<boolean>;
  pickPort: () => Promise<number>;
  launch: (
    executable: string,
    port: number,
    originalArguments?: string | readonly string[],
  ) => Promise<void>;
  waitForCdp: (
    spec: DesktopCdpHostSpec,
    ports: readonly number[],
    timeoutMs: number,
  ) => Promise<DesktopCdpEndpoint | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  exists: (file: string) => boolean;
  onVerification?: (endpoint: DesktopCdpEndpoint | null) => void;
}

function processIdentity(processInfo: DesktopProcess): string {
  return `${processInfo.pid}:${processInfo.createdAtMs ?? "unknown"}`;
}

function normalizeExecutableForCompare(filePath: string): string {
  const raw = String(filePath ?? "").trim().replaceAll("\\", "/");
  return /^[a-z]:\//i.test(raw) ? raw.toLowerCase() : raw;
}

interface DesktopProfileIdentity {
  valid: boolean;
  isChildType: boolean;
  userDataDir: string | null;
  profileDirectory: string | null;
  dataDir: string | null;
}

function stripCommandExecutable(commandLine: string, executablePath: string): { valid: boolean; remainder: string } {
  const trimmed = String(commandLine ?? "").trim();
  if (!trimmed) return { valid: false, remainder: "" };
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    const close = trimmed.indexOf(first, 1);
    if (close < 0) return { valid: false, remainder: "" };
    return { valid: true, remainder: trimmed.slice(close + 1).trim() };
  }
  const cleanExe = String(executablePath ?? "").trim();
  if (
    cleanExe &&
    trimmed.toLowerCase().startsWith(cleanExe.toLowerCase()) &&
    (trimmed.length === cleanExe.length || /\s/.test(trimmed[cleanExe.length]!))
  ) {
    return { valid: true, remainder: trimmed.slice(cleanExe.length).trim() };
  }
  const space = trimmed.search(/\s/);
  if (space < 0) return { valid: true, remainder: "" };
  return { valid: true, remainder: trimmed.slice(space + 1).trim() };
}

function isValidProcessText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\uFFFD");
}

function readableProcess(row: DesktopProcess): boolean {
  return Number.isInteger(row?.pid) && row.pid > 0 &&
    isValidProcessText(row.commandLine) && isValidProcessText(row.executablePath) &&
    row.createdAtMs != null && Number.isFinite(row.createdAtMs) && row.createdAtMs > 0;
}

// Never interpret an unavailable or partially decoded snapshot as an empty one.
async function readRepairSnapshot(operations: DesktopRepairOperations): Promise<DesktopProcess[] | null> {
  try {
    const rows = await operations.listProcesses();
    return Array.isArray(rows) && rows.every(readableProcess) ? rows : null;
  } catch {
    return null;
  }
}

function normalizeProfilePathValue(value: string, caseInsensitive: boolean): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let normalized = trimmed.replaceAll("\\", "/");
  const isUnc = normalized.startsWith("//");
  normalized = (isUnc ? "//" : "") + normalized.slice(isUnc ? 2 : 0).replace(/\/+/g, "/");
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized) && normalized !== "//") {
    normalized = normalized.replace(/\/+$/, "");
  }
  return caseInsensitive || /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function normalizeProfileNameValue(value: string, caseInsensitive: boolean): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function extractDesktopProfileIdentity(
  commandLine: string,
  executablePath: string,
  caseInsensitive = true,
  argv?: readonly string[],
): DesktopProfileIdentity {
  const stripped = stripCommandExecutable(commandLine, executablePath);
  if (!stripped.valid) {
    return { valid: false, isChildType: false, userDataDir: null, profileDirectory: null, dataDir: null };
  }
  const tokenized = argv ? { valid: true, tokens: argv.slice(1) } : tokenizeCommandArguments(stripped.remainder);
  if (!tokenized.valid) {
    return { valid: false, isChildType: false, userDataDir: null, profileDirectory: null, dataDir: null };
  }
  let isChildType = false;
  let userDataDir: string | null = null;
  let profileDirectory: string | null = null;
  let dataDir: string | null = null;

  const { tokens } = tokenized;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i]!;
    if (raw === "--") break;
    if (!raw.startsWith("--")) continue;
    const eq = raw.indexOf("=");
    const flag = (eq >= 0 ? raw.slice(0, eq) : raw).toLowerCase();
    const inlineValue = eq >= 0 ? raw.slice(eq + 1) : null;

    if (flag === "--type") {
      isChildType = true;
      if (inlineValue === null && i + 1 < tokens.length && !tokens[i + 1]!.startsWith("--")) {
        i += 1;
      }
      continue;
    }

    if (flag === "--user-data-dir" || flag === "--profile-directory" || flag === "--data-dir") {
      let val: string | null = inlineValue;
      if (val === null) {
        const next = tokens[i + 1];
        if (!next || next.startsWith("--")) {
          return { valid: false, isChildType, userDataDir: null, profileDirectory: null, dataDir: null };
        }
        val = next;
        i += 1;
      }
      if (flag === "--user-data-dir") {
        const norm = normalizeProfilePathValue(val, caseInsensitive);
        if (!norm) return { valid: false, isChildType, userDataDir: null, profileDirectory: null, dataDir: null };
        userDataDir = norm;
      } else if (flag === "--data-dir") {
        const norm = normalizeProfilePathValue(val, caseInsensitive);
        if (!norm) return { valid: false, isChildType, userDataDir: null, profileDirectory: null, dataDir: null };
        dataDir = norm;
      } else {
        const norm = normalizeProfileNameValue(val, caseInsensitive);
        if (!norm) return { valid: false, isChildType, userDataDir: null, profileDirectory: null, dataDir: null };
        profileDirectory = norm;
      }
    }
  }

  return { valid: true, isChildType, userDataDir, profileDirectory, dataDir };
}

const MAX_REPAIR_REPLACEMENT_GENERATIONS = 3;

function isValidFreshReplacement(
  candidate: DesktopProcess,
  previous: DesktopProcess,
  spec: DesktopCdpHostSpec,
  nowMs: number,
): boolean {
  if (!Number.isInteger(candidate.pid) || candidate.pid < 1) return false;
  if (candidate.port != null) return false;
  if (
    candidate.createdAtMs == null ||
    !Number.isFinite(candidate.createdAtMs) ||
    previous.createdAtMs == null ||
    !Number.isFinite(previous.createdAtMs)
  ) {
    return false;
  }
  if (classifyDesktopStartupProcess(candidate, nowMs) !== "repair-now") {
    return false;
  }
  // A handoff replacement cannot predate the previous generation; never allow
  // negative clock-skew tolerance to adopt an earlier unrelated process.
  if (candidate.createdAtMs < previous.createdAtMs) {
    return false;
  }
  if (candidate.createdAtMs > nowMs) {
    return false;
  }
  if (/\s--type(?:=|\s)/.test(candidate.commandLine || "")) {
    return false;
  }
  if (
    candidate.name &&
    spec.processName &&
    candidate.name.toLowerCase() !== spec.processName.toLowerCase()
  ) {
    return false;
  }
  const candidateExe = normalizeExecutableForCompare(candidate.executablePath);
  if (!candidateExe) return false;
  const allowedExes = new Set(
    [
      previous.executablePath,
      ...spec.executableCandidates,
      ...(spec.linux?.executableCandidates ?? []),
    ]
      .filter(Boolean)
      .map(normalizeExecutableForCompare),
  );
  if (!allowedExes.has(candidateExe)) return false;

  const caseInsensitive =
    /^[a-z]:\//i.test(candidateExe) || (!previous.argv && spec.processName.toLowerCase().endsWith(".exe"));
  const prevProfile = extractDesktopProfileIdentity(
    previous.commandLine,
    previous.executablePath,
    caseInsensitive,
    previous.argv,
  );
  const candProfile = extractDesktopProfileIdentity(
    candidate.commandLine,
    candidate.executablePath,
    caseInsensitive,
    candidate.argv,
  );
  if (!prevProfile.valid || !candProfile.valid || candProfile.isChildType) {
    return false;
  }
  if (
    candProfile.userDataDir !== prevProfile.userDataDir ||
    candProfile.profileDirectory !== prevProfile.profileDirectory ||
    candProfile.dataDir !== prevProfile.dataDir
  ) {
    return false;
  }
  return true;
}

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
  let delayApplied = false;
  while (operations.now() < deadline) {
    const currentKey = processIdentity(current);
    if (!killed.has(currentKey)) {
      if (!canStartAction()) {
        log?.warn(`${spec.displayName} 超出启动修复总预算，停止继续终止进程。`);
        reportElapsed("terminate-budget-exceeded", "aborted");
        return expired();
      }
      stopped = (await operations.terminate(current)) || stopped;
      killed.add(currentKey);
      gracefulAt.set(currentKey, operations.now());
      if (isOverBudget()) {
        log?.warn(`${spec.displayName} 终止旧进程耗时超出总预算，中止自动重启。`);
        reportElapsed("post-terminate-budget-exceeded", "aborted");
        return expired();
      }
    }
    const rows = await readRepairSnapshot(operations);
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
      const afterDelay = await readRepairSnapshot(operations);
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

export function startDesktopStartupRepairMonitor(
  spec: DesktopCdpHostSpec,
  log?: DesktopEnsureLog,
): DesktopRepairMonitor {
  if (spec.startupRepair === false) return { close() {} };
  if (process.platform === "linux") return startLinuxDesktopStartupRepairMonitor(spec, log);
  if (process.platform !== "win32") return { close() {} };
  let closed = false;
  let child: ChildProcess | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  const shutdown = new AbortController();
  const observe = createStartupRepairPipeline(spec, log, { signal: shutdown.signal });
  const start = () => {
    if (closed) return;
    const monitor = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildWindowsDesktopProcessStartScript(spec, process.pid),
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    child = monitor;
    const lines = readline.createInterface({ input: monitor.stdout! });
    lines.on("line", (line) => {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (raw.snapshot === true && Array.isArray(raw.rows)) {
        const rows = raw.rows.flatMap((value) => {
          if (!value || typeof value !== "object") return [];
          const row = value as Record<string, unknown>;
          const commandLine = typeof row.cmd === "string" ? row.cmd : "";
          const name = typeof row.name === "string" ? row.name : "";
          const executablePath = typeof row.exe === "string" ? row.exe : "";
          if (!isDesktopMainProcess(spec, commandLine, name, executablePath)) return [];
          const flags = parseRemoteDebuggingFlags(commandLine);
          return [{
            pid: Number(row.pid) || 0,
            name,
            executablePath,
            commandLine,
            port: flags.safe ? flags.port : null,
            createdAtMs: Number(row.created) || null,
          } satisfies DesktopProcess];
        });
        void observe(rows).catch((error) => {
          log?.warn(`${spec.displayName} 启动修复失败：${String(error)}`);
        });
        return;
      }
    });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      lines.close();
      if (child === monitor) child = null;
      if (!closed) restartTimer = setTimeout(start, 1_000);
    };
    monitor.once("error", finish);
    monitor.once("exit", finish);
    void listDesktopProcesses(spec, true).then((rows) => {
      return observe(rows);
    }).catch((error) => {
      log?.warn(`${spec.displayName} 快照扫描失败：${String(error)}`);
    });
  };
  start();
  return {
    close() {
      closed = true;
      shutdown.abort();
      if (restartTimer) clearTimeout(restartTimer);
      child?.kill();
      child = null;
    },
  };
}

export function createStartupRepairPipeline(
  spec: DesktopCdpHostSpec,
  log?: DesktopEnsureLog,
  options: {
    now?: () => number;
    signal?: AbortSignal;
    repair?: (
      row: DesktopProcess,
      context: DesktopRepairContext,
      controls: {
        markVerified: () => boolean;
        markVerificationFailed: () => boolean;
      },
    ) => Promise<DesktopRepairResult | void>;
    minStableSamples?: number;
  } = {},
): (rows: DesktopProcess[]) => Promise<void> {
  const now = options.now ?? Date.now;
  const controller: DesktopStartupRepairController = new DesktopStartupRepairController((row, context): Promise<DesktopRepairResult | void> => {
    const controls = {
      markVerified: (): boolean => controller.markVerified(context.attemptToken),
      markVerificationFailed: (): boolean =>
        controller.markVerificationFailed(context.attemptToken),
    };
    if (options.signal?.aborted) return Promise.resolve("deferred");
    if (options.repair) return options.repair(row, context, controls);
    return repairDesktopProcess(spec, row, log, {
      ...(options.signal ? { signal: options.signal } : {}),
      onVerification: (endpoint) => {
        if (endpoint) controls.markVerified();
        else controls.markVerificationFailed();
      },
    });
  },
    now,
    DEFAULT_DESKTOP_REPAIR_WINDOW_MS,
    spec.repairSuppressionMs ?? 0,
  );
  const tracker = new DesktopStartupSnapshotTracker(async (row) => {
    if (options.signal?.aborted) return;
    const result = await controller.observe(row);
    if (result === "repair-suppressed") {
      log?.info(`${spec.displayName} 本次启动已在已验证的 CDP 修复窗口内，跳过重复修复。`);
    } else if (result === "repair-failed") {
      log?.warn(`${spec.displayName} CDP 修复未通过端口和目标页验证；本次进程不再自动重启。`);
    }
  }, { minStableSamples: options.minStableSamples ?? 1, now });
  return async (rows) => {
    if (options.signal?.aborted) return;
    controller.observeSnapshot(rows);
    await tracker.observeSnapshot(rows);
  };
}

/**
 * Linux has no process-start event without privileges; a 500 ms /proc
 * snapshot matches the Windows monitor's sampling interval and feeds the same
 * controller, so the one-repair-per-fresh-process invariant is shared.
 */
function startLinuxDesktopStartupRepairMonitor(
  spec: DesktopCdpHostSpec,
  log?: DesktopEnsureLog,
): DesktopRepairMonitor {
  if (!spec.linux?.executableCandidates.length) return { close() {} };
  const shutdown = new AbortController();
  const observe = createStartupRepairPipeline(spec, log, { signal: shutdown.signal });
  let closed = false;
  let busy = false;
  const tick = () => {
    if (closed || busy) return;
    busy = true;
    void listDesktopProcesses(spec, true)
      .then((rows) => {
        // Like the Windows monitor, a repair transaction must not block sampling.
        void observe(rows).catch((error) => {
          log?.warn(`${spec.displayName} 启动修复失败：${String(error)}`);
        });
      })
      .catch((error) => log?.warn(`${spec.displayName} 快照扫描失败：${String(error)}`))
      .finally(() => { busy = false; });
  };
  const timer = setInterval(tick, 500);
  tick();
  return {
    close() {
      closed = true;
      shutdown.abort();
      clearInterval(timer);
    },
  };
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
