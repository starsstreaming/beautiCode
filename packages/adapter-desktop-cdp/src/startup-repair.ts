import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { StartupRepairChain } from "@beauticode/core";
import { parseRemoteDebuggingFlags } from "./cdp.js";
import { buildWindowsDesktopProcessStartScript, isDesktopMainProcess, listDesktopProcesses } from "./launch.js";
import type { DesktopCdpHostSpec, DesktopEnsureLog, DesktopProcess } from "./types.js";
import { DEFAULT_DESKTOP_REPAIR_WINDOW_MS, classifyDesktopStartupProcess, type DesktopStartupDecision, type DesktopRepairResult } from "./repair-snapshot.js";
import { repairDesktopProcess } from "./repair-restart.js";
export { DEFAULT_DESKTOP_REPAIR_WINDOW_MS, DEFAULT_DESKTOP_CDP_POLL_INTERVAL_MS, classifyDesktopStartupProcess, extractDesktopProfileIdentity, type DesktopStartupDecision, type DesktopRepairOperations, type DesktopRepairResult } from "./repair-snapshot.js";
export { repairDesktopProcess, waitForDesktopCdp } from "./repair-restart.js";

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
