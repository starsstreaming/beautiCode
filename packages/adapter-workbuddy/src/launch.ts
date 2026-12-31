import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { savedWorkBuddyPort, validPort } from "./saved-port.js";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_WORKBUDDY_CDP_PORT,
  DEFAULT_WORKBUDDY_CDP_PORTS,
  WORKBUDDY_CDP_ENV_KEY,
  discoverWorkBuddyCdp,
  probeCdpPort,
  probeWorkBuddyCdp,
  type DiscoveredWorkBuddyCdp,
} from "./discovery.js";

import { listWorkBuddyProcesses, type WorkBuddyProcess } from "./process-discovery.js";
export { isWorkBuddyMainProcess, listWorkBuddyProcesses, parsePsElapsedSeconds, type WorkBuddyProcess } from "./process-discovery.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_WORKBUDDY_REPAIR_WINDOW_MS = 10_000;

export type WorkBuddyStartupProcessDecision =
  | "repair-now"
  | "wait-for-cdp"
  | "ignore-stale";

export function classifyWorkBuddyStartupProcess(
  proc: WorkBuddyProcess,
  nowMs = Date.now(),
  repairWindowMs = DEFAULT_WORKBUDDY_REPAIR_WINDOW_MS,
): WorkBuddyStartupProcessDecision {
  if (proc.port != null) return "wait-for-cdp";
  if (proc.createdAtMs == null || !Number.isFinite(proc.createdAtMs)) {
    return "ignore-stale";
  }
  const ageMs = nowMs - proc.createdAtMs;
  return ageMs >= 0 && ageMs < repairWindowMs
    ? "repair-now"
    : "ignore-stale";
}

export interface WorkBuddyEnsureLog {
  info: (...m: string[]) => void;
  warn: (...m: string[]) => void;
}

export type WorkBuddyLaunchErrorCode =
  | "executable-not-found"
  | "installation-mismatch"
  | "multiple-main-processes"
  | "already-running-without-cdp"
  | "cdp-target-unavailable";

function workBuddyLaunchError(
  code: WorkBuddyLaunchErrorCode,
  message: string,
): Error & { code: WorkBuddyLaunchErrorCode } {
  const error = new Error(message) as Error & { code: WorkBuddyLaunchErrorCode };
  error.code = code;
  return error;
}

export interface EnsureWorkBuddyCdpDeps {
  discover?: typeof discoverWorkBuddyCdp;
  listProcesses?: typeof listWorkBuddyProcesses;
  findExecutable?: () => string | null;
  pickPort?: (preferred: number) => Promise<number>;
  launchWithCdp?: (port: number, executable: string) => Promise<void>;
  waitForCdp?: (
    ports: readonly number[],
    timeoutMs: number,
  ) => Promise<DiscoveredWorkBuddyCdp | null>;
  stopFreshProcess?: (proc: WorkBuddyProcess) => Promise<boolean>;
  now?: () => number;
}

export interface EnsureWorkBuddyCdpOptions {
  preferredPort?: number;
  launch?: boolean;
  /** Whether a missing WorkBuddy process may be launched. Disable in guards. */
  launchIfMissing?: boolean;
  restartIfBlind?: boolean;
  repairWindowMs?: number;
  timeoutMs?: number;
  log?: WorkBuddyEnsureLog;
  deps?: EnsureWorkBuddyCdpDeps;
}

export interface EnsuredWorkBuddyCdp extends DiscoveredWorkBuddyCdp {
  launched: boolean;
  restarted: boolean;
}

export function workBuddyInstallCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const values = [
      env.BEAUTICODE_WORKBUDDY_EXECUTABLE &&
      /^[a-z]:[\\/]/i.test(env.BEAUTICODE_WORKBUDDY_EXECUTABLE) &&
      path.win32.basename(env.BEAUTICODE_WORKBUDDY_EXECUTABLE).toLowerCase() === "workbuddy.exe"
        ? env.BEAUTICODE_WORKBUDDY_EXECUTABLE
        : "",
      path.join(local, "Programs", "WorkBuddy", "WorkBuddy.exe"),
      path.join(local, "WorkBuddy", "WorkBuddy.exe"),
      path.join(pf, "WorkBuddy", "WorkBuddy.exe"),
      path.join(pf86, "WorkBuddy", "WorkBuddy.exe"),
    ];
    try {
      const recordPath = path.join(local, "beauticode", "hosts", "workbuddy", "executable.json");
      const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as {
        schema?: unknown;
        host?: unknown;
        path?: unknown;
      };
      const candidate = typeof record?.path === "string" ? record.path : "";
      if (
        record?.schema === "beauticode.host-executable/v1" &&
        record.host === "workbuddy" &&
        /^[a-z]:[\\/]/i.test(candidate) &&
        path.win32.basename(candidate).toLowerCase() === "workbuddy.exe" &&
        fs.existsSync(candidate)
      ) {
        const canonical = path.win32.normalize(fs.realpathSync.native(candidate));
        if (/^[a-z]:[\\/]/i.test(canonical) && path.win32.basename(canonical).toLowerCase() === "workbuddy.exe") {
          values.push(canonical);
        }
      }
    } catch { /* Missing or invalid ownership record must not change default discovery. */ }
    const unique = new Map<string, string>();
    for (const value of values.filter(Boolean)) {
      const normalized = path.win32.normalize(value);
      if (!unique.has(normalized.toLowerCase())) unique.set(normalized.toLowerCase(), normalized);
    }
    return [...unique.values()];
  }
  if (platform === "darwin") {
    return [
      "/Applications/WorkBuddy.app/Contents/MacOS/Electron",
      "/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy",
    ];
  }
  if (platform === "linux") {
    // Official Tencent .deb installs to /opt/WorkBuddy.
    return [
      "/opt/WorkBuddy/workbuddy",
      "/opt/workbuddy/workbuddy",
      "/usr/lib/workbuddy/workbuddy",
      path.posix.join(home, ".local", "share", "WorkBuddy", "workbuddy"),
    ];
  }
  return [];
}

export function findWorkBuddyExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  for (const candidate of workBuddyInstallCandidates(env, platform)) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      if (platform === "win32" &&
          path.win32.basename(fs.realpathSync.native(candidate)).toLowerCase() !== "workbuddy.exe") continue;
      return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export async function isLoopbackPortFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

export async function pickAvailableLoopbackPort(
  preferred: number = DEFAULT_WORKBUDDY_CDP_PORT,
): Promise<number> {
  const ordered = [
    preferred,
    ...DEFAULT_WORKBUDDY_CDP_PORTS.filter((p) => p !== preferred),
  ];
  for (const port of ordered) {
    const existing = await probeCdpPort(port, { timeoutMs: 200 });
    if (!existing && (await isLoopbackPortFree(port))) return port;
    const workbuddy = await probeWorkBuddyCdp(port, { timeoutMs: 200 });
    if (workbuddy) return port;
  }
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        address && typeof address === "object" ? address.port : preferred;
      server.close(() => resolve(port));
    });
  });
}

export async function stopWorkBuddyProcesses(
  procs: readonly WorkBuddyProcess[],
): Promise<void> {
  for (const proc of procs) {
    if (!proc.pid || proc.pid <= 0) continue;
    if (process.platform === "win32") {
      await execFileAsync("taskkill.exe", ["/PID", String(proc.pid), "/T"], {
        windowsHide: true,
        timeout: 8_000,
      }).catch(() => {});
    } else {
      try {
        process.kill(proc.pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const still = await listWorkBuddyProcesses();
    if (still.length === 0) return;
    await delay(200);
  }
  for (const proc of await listWorkBuddyProcesses()) {
    if (process.platform === "win32") {
      await execFileAsync(
        "taskkill.exe",
        ["/PID", String(proc.pid), "/T", "/F"],
        { windowsHide: true, timeout: 8_000 },
      ).catch(() => {});
    } else {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
}

export async function launchWorkBuddyWithCdp(
  port: number,
  executable: string,
): Promise<void> {
  const child = spawn(executable, [], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, [WORKBUDDY_CDP_ENV_KEY]: String(port) },
    windowsHide: false,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}

async function stopFreshWorkBuddyProcess(
  proc: WorkBuddyProcess,
): Promise<boolean> {
  if (!proc.pid || proc.pid <= 0) return false;
  if (process.platform === "win32") {
    try {
      await execFileAsync(
        "taskkill.exe",
        ["/PID", String(proc.pid), "/T", "/F"],
        { windowsHide: true, timeout: 2_000 },
      );
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(proc.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

async function waitForWorkBuddyCdp(
  ports: readonly number[],
  timeoutMs: number,
): Promise<DiscoveredWorkBuddyCdp | null> {
  const candidates = [
    ...new Set([...ports, ...DEFAULT_WORKBUDDY_CDP_PORTS]),
  ];
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  while (Date.now() < deadline) {
    const hit = await discoverWorkBuddyCdp({
      ports: candidates,
      timeoutMs: 400,
    });
    if (hit) return hit;
    await delay(400);
  }
  return null;
}

/**
 * Codex-style ensure: attach if a WorkBuddy CDP is already up; otherwise
 * launch (or restart a blind instance) with WORKBUDDY_REMOTE_DEBUGGING_PORT.
 */
export async function ensureWorkBuddyCdp(
  opts: EnsureWorkBuddyCdpOptions = {},
): Promise<EnsuredWorkBuddyCdp> {
  const envPort = opts.preferredPort === undefined ? validPort(process.env[WORKBUDDY_CDP_ENV_KEY]) : undefined;
  const preferred = opts.preferredPort ?? savedWorkBuddyPort() ?? envPort ?? DEFAULT_WORKBUDDY_CDP_PORT;
  const launch = opts.launch !== false;
  const launchIfMissing = opts.launchIfMissing !== false;
  const restartIfBlind = opts.restartIfBlind !== false;
  const repairWindowMs =
    opts.repairWindowMs ?? DEFAULT_WORKBUDDY_REPAIR_WINDOW_MS;
  const timeoutMs = opts.timeoutMs ?? 40_000;
  const log = opts.log;
  const discover = opts.deps?.discover ?? discoverWorkBuddyCdp;
  const listProcs = opts.deps?.listProcesses ?? listWorkBuddyProcesses;
  const findExe = opts.deps?.findExecutable ?? (() => findWorkBuddyExecutable());
  const pickPort = opts.deps?.pickPort ?? pickAvailableLoopbackPort;
  const launchWithCdp = opts.deps?.launchWithCdp ?? launchWorkBuddyWithCdp;
  const waitCdp = opts.deps?.waitForCdp ?? waitForWorkBuddyCdp;
  const stopFresh = opts.deps?.stopFreshProcess ?? stopFreshWorkBuddyProcess;
  const now = opts.deps?.now ?? Date.now;

  const existing = await discover({
    ports: [preferred, ...DEFAULT_WORKBUDDY_CDP_PORTS],
    timeoutMs: 450,
  });
  if (existing) {
    return { ...existing, launched: false, restarted: false };
  }
  // A running instance may still be using the previous login environment.
  // Probe only a valid extra port, and only if normal discovery found nothing.
  if (envPort && envPort !== preferred && !DEFAULT_WORKBUDDY_CDP_PORTS.includes(envPort)) {
    const alternate = await probeWorkBuddyCdp(envPort, { timeoutMs: 450 });
    if (alternate) return { ...alternate, launched: false, restarted: false };
  }

  if (!launch) {
    throw workBuddyLaunchError(
      "cdp-target-unavailable",
      `WorkBuddy CDP is missing on loopback (preferred ${preferred}). Start WorkBuddy with ${WORKBUDDY_CDP_ENV_KEY}.`,
    );
  }

  const procs = await listProcs();
  const exe =
    findExe() ||
    parseExecutableFromCommand(procs[0]?.commandLine ?? "");
  if (!exe && procs.length === 0) {
    throw workBuddyLaunchError(
      "executable-not-found",
      "找不到 WorkBuddy。请先安装，或用带 WORKBUDDY_REMOTE_DEBUGGING_PORT 的方式启动它。",
    );
  }

  let selectedPort: number | undefined;
  let restarted = false;
  if (procs.length > 0) {
    const hasCdp = procs.some((p) => p.port != null);
    if (!restartIfBlind && procs.length > 1) {
      throw workBuddyLaunchError(
        "multiple-main-processes",
        "检测到多个 WorkBuddy 主进程；为保护用户会话，不自动启动或重启。",
      );
    }
    if (!hasCdp && restartIfBlind) {
      const repairable = procs.filter(
        (proc) =>
          classifyWorkBuddyStartupProcess(proc, now(), repairWindowMs) ===
          "repair-now",
      );
      if (repairable.length !== 1 || procs.length !== 1) {
        throw workBuddyLaunchError(
          procs.length > 1
            ? "multiple-main-processes"
            : "already-running-without-cdp",
          "WorkBuddy 已运行超过 10 秒或存在多个主进程；为保护用户会话，不自动重启。",
        );
      }
      if (!exe) {
        throw workBuddyLaunchError(
          "executable-not-found",
          "找不到 WorkBuddy。请先安装，或用带 WORKBUDDY_REMOTE_DEBUGGING_PORT 的方式启动它。",
        );
      }
      const proc = repairable[0]!;
      selectedPort = await pickPort(preferred);
      const latest = await listProcs();
      if (latest.length !== 1 || latest[0]?.pid !== proc.pid ||
          latest[0].createdAtMs !== proc.createdAtMs || latest[0].executablePath !== proc.executablePath ||
          latest[0].port != null || latest[0].commandLine !== proc.commandLine) {
        throw workBuddyLaunchError("already-running-without-cdp", "进程身份或调试状态已改变，取消本次重启。");
      }
      if (!matchesRunningInstallation(proc.executablePath, exe)) {
        throw workBuddyLaunchError("installation-mismatch",
          "无法确认 WorkBuddy 启动器与运行中的版本属于同一安装，已保留原进程。请从当前安装目录手动启动。");
      }
      if (classifyWorkBuddyStartupProcess(proc, now(), repairWindowMs) !== "repair-now") {
        throw workBuddyLaunchError("already-running-without-cdp", "已超出安全重启窗口，保留当前 WorkBuddy。");
      }
      log?.warn(
        `WorkBuddy 新主进程 ${proc.pid} 没有 CDP，正在执行一次修复性重启…`,
      );
      if (!(await stopFresh(proc))) {
        throw new Error("WorkBuddy 新主进程已退出，取消本次自动重启。");
      }
      await delay(120);
      restarted = true;
    } else if (hasCdp) {
      const declaredPorts = procs
        .map((proc) => proc.port)
        .filter((port): port is number => port != null);
      const waiting = await waitCdp(
        declaredPorts,
        Math.min(timeoutMs, 8_000),
      );
      if (waiting) return { ...waiting, launched: false, restarted: false };
      throw workBuddyLaunchError(
        "cdp-target-unavailable",
        "WorkBuddy 进程带有调试端口，但本机 CDP 尚未就绪。",
      );
    } else if (!restartIfBlind) {
      throw workBuddyLaunchError(
        "already-running-without-cdp",
        "WorkBuddy 已在运行但未开启 CDP。请退出后用带 WORKBUDDY_REMOTE_DEBUGGING_PORT 的方式启动。",
      );
    }
  } else if (!launchIfMissing) {
    throw new Error("WorkBuddy 未运行；等待用户从原始图标启动。");
  }

  if (!exe) {
    throw workBuddyLaunchError(
      "executable-not-found",
      "找不到 WorkBuddy。请先安装，或用带 WORKBUDDY_REMOTE_DEBUGGING_PORT 的方式启动它。",
    );
  }
  const port = selectedPort ?? await pickPort(preferred);
  log?.info(`带 ${WORKBUDDY_CDP_ENV_KEY}=${port} 启动 WorkBuddy`);
  await launchWithCdp(port, exe);
  const ready = await waitCdp([port], timeoutMs);
  if (!ready) {
    throw workBuddyLaunchError(
      "cdp-target-unavailable",
      `已启动 WorkBuddy，但 ${timeoutMs}ms 内未出现本机 CDP。请确认官方版本仍读取 ${WORKBUDDY_CDP_ENV_KEY}。`,
    );
  }
  return { ...ready, launched: true, restarted };
}

function matchesRunningInstallation(running: string, launcher: string): boolean {
  if (!path.isAbsolute(running) || !path.isAbsolute(launcher)) return false;
  try {
    if (!fs.statSync(running).isFile() || !fs.statSync(launcher).isFile()) return false;
    const main = fs.realpathSync.native(running);
    const entry = fs.realpathSync.native(launcher);
    if (!/\.exe$/i.test(main) && process.platform !== "win32") return main === entry;
    if (path.basename(entry).toLowerCase() !== "workbuddy.exe") return false;
    if (entry === main) return true;
    const relative = path.relative(path.dirname(entry), main).split(path.sep);
    return relative.pop()?.toLowerCase() === "workbuddy-app.exe" &&
      (relative.length === 0 || (relative.length === 1 &&
        /^(?:app-|v)?\d+(?:\.\d+)+(?:[-+][a-z0-9.-]+)?$/i.test(relative[0]!)));
  } catch { return false; }
}

function parseExecutableFromCommand(commandLine: string): string | null {
  if (!commandLine) return null;
  const quoted = commandLine.match(/^"([^"]+\.(?:exe|app\/Contents\/MacOS\/[^"]+))"/i);
  const candidate = quoted?.[1] ?? commandLine.split(/\s+/)[0];
  // WorkBuddy-app.exe is evidence of a running desktop, not the user
  // launcher. Never stop a healthy process if we cannot relaunch it safely.
  if (!candidate || !path.isAbsolute(candidate)) return null;
  try {
    if (!fs.statSync(candidate).isFile()) return null;
    const resolved = fs.realpathSync.native(candidate);
    const name = path.basename(resolved).toLowerCase();
    if (name === "workbuddy-app.exe") return null;
    if (process.platform === "win32" || candidate.toLowerCase().endsWith(".exe")) {
      return name === "workbuddy.exe" ? resolved : null;
    }
    return candidate;
  }
  catch { return null; }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
