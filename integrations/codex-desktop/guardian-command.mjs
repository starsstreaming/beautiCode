import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const VERSION_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
export const NODE_EXE_RE = /^node(?:-v[\d.]+(?:-[a-f0-9]+)?)?(?:\.exe)?$/i;
export const POWERSHELL_EXE_RE = /^(?:powershell|pwsh)(?:\.exe)?$/i;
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
export const PID_REUSE_CLOCK_SKEW_MS = 5_000;
export const FRESH_PARTIAL_LOCK_MS = 10_000;
export const UPGRADE_LOCK_STALE_MS = 30_000;
export const PENDING_HANDOFF_MS = 8_000;
export const CREATED_AT_MATCH_TOLERANCE_MS = 5;
export const LINUX_CLOCK_TICKS_PER_SECOND = 100;
export const WINDOWS_CIM_TIMEOUT_MS = 12_000;
export const WINDOWS_KILL_TIMEOUT_MS = 10_000;
export const MANAGED_SCRIPT_BASENAMES = new Set([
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

export function basenameAny(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

export function configuredNodeExecutables(roots = [], env = process.env, platform = process.platform) {
  const paths = new Set();
  const names = new Set();
  const add = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    const norm = normalizeComparablePath(candidate, platform);
    if (norm) paths.add(norm);
    // Derive both keys from the same normalized value, including outer
    // quotes and padding commonly copied into environment variables.
    const base = basenameAny(norm);
    if (base) names.add(base);
  };
  add(env?.BEAUTICODE_NODE_PATH);
  add(env?.BEAUTICODE_STABLE_NODE_PATH);
  for (const root of normalizeRootList(roots)) {
    try {
      const raw = readFileSync(path.join(root, "node-source.json"), "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed?.path === "string") add(parsed.path);
    } catch { /* optional */ }
  }
  return { paths, names };
}

export function classifyInterpreterName(exe, extraNodes = null, platform = process.platform) {
  const base = basenameAny(exe);
  if (NODE_EXE_RE.test(base)) return "node";
  if (POWERSHELL_EXE_RE.test(base)) return "powershell";
  if (POSIX_SH_RE.test(base)) return "sh";
  if (extraNodes && (extraNodes.paths.size > 0 || extraNodes.names.size > 0)) {
    const norm = normalizeComparablePath(exe, platform);
    if (norm && extraNodes.paths.has(norm)) return "node";
    const key = basenameAny(norm);
    // A bare process name can be all a probe returned. A full path must
    // match the configured location, even if the basename is identical.
    if (key && extraNodes.names.has(key)) return base === exe ? "node" : "unverified-node";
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
    // A text-only Linux probe may have joined argv with spaces. Consume a
    // multi-token prefix only when the executable itself confirms it.
    if (platform === "linux" && !tokens[0].quoted && executablePath.startsWith("/")) {
      const parts = executablePath.split(/\s+/);
      if (parts.length > 1 && parts.every((s, i) => tokens[i]?.value === s && !tokens[i].quoted)) {
        return { kind: hintedKind, exe: executablePath, rest: tokens.slice(parts.length) };
      }
    }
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

export function extractExecutedEntrypoint(commandLine, executablePath = "", opts = {}) {
  const tokens = Array.isArray(opts.argv) && opts.argv.length > 0
    ? opts.argv.map((value) => ({ value: String(value), quoted: true }))
    : tokenizeCommandLine(commandLine);
  const parsed = consumeExecutableTokens(tokens, executablePath, opts.extraNodes ?? null, opts.platform);
  if (!parsed) return null;
  const { kind, rest } = parsed;

  if (kind === "node" || kind === "unverified-node") {
    let i = 0;
    while (i < rest.length) {
      const arg = rest[i].value;
      if (arg === "--") {
        i += 1;
        break;
      }
      if (NODE_NON_SCRIPT_FLAGS.has(arg.split("=", 1)[0])) return null;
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
    // A bare argv[0] cannot override a conflicting full path from the OS.
    const probed = classifyInterpreterName(executablePath, opts.extraNodes, opts.platform);
    return { kind: probed === "unverified-node" ? probed : kind, script: found.script, args: trailing };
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

// A custom Node executable may have moved since the running version started.
// This evidence can block a handoff, but must never authorize termination.
export function hasUnverifiedCodexInterpreter(commandLine, helperHomes, opts = {}) {
  const roots = normalizeRootList(helperHomes);
  const extraNodes = opts.extraNodes ?? configuredNodeExecutables(roots, opts.env, opts.platform);
  if (!extraNodes.names.size) return false;
  const entry = extractExecutedEntrypoint(commandLine, opts.executablePath, {
    argv: opts.argv, extraNodes, platform: opts.platform,
  });
  if (entry?.kind !== "unverified-node" || entry.args.includes("--quick-launch")) return false;
  const names = opts.includeWatchHost ? ["watch-host.mjs", "codex-watchdog.mjs"] : ["codex-watchdog.mjs"];
  return isManagedScriptUnderRoots(entry.script, roots, names, { allowVersioned: true, platform: opts.platform });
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
  if (opts.expectedGuardian && (entry.kind !== "node" ||
      normalizeComparablePath(entry.script, opts.platform) !== normalizeComparablePath(opts.expectedGuardian, opts.platform))) {
    return false;
  }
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
