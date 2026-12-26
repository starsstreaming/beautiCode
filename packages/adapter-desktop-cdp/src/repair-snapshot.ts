import { tokenizeCommandArguments } from "./launch.js";
import type { DesktopCdpEndpoint, DesktopCdpHostSpec, DesktopProcess } from "./types.js";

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

export function processIdentity(processInfo: DesktopProcess): string {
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

export function readableProcess(row: DesktopProcess): boolean {
  return Number.isInteger(row?.pid) && row.pid > 0 &&
    isValidProcessText(row.commandLine) && isValidProcessText(row.executablePath) &&
    row.createdAtMs != null && Number.isFinite(row.createdAtMs) && row.createdAtMs > 0;
}

// Never interpret an unavailable or partially decoded snapshot as an empty one.
export async function readRepairSnapshot(operations: DesktopRepairOperations): Promise<DesktopProcess[] | null | undefined> {
  try {
    const rows = await operations.listProcesses();
    return Array.isArray(rows) && rows.every(readableProcess) ? rows : null;
  } catch {
    // A query failure can be retried. An unreadable row is positive
    // evidence of a possible other instance and must veto the restart.
    return undefined;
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

export const MAX_REPAIR_REPLACEMENT_GENERATIONS = 3;

export function isValidFreshReplacement(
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
