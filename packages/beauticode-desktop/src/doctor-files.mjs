import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectDshInstallation } from "./dsh-installation.mjs";
import { codexPluginHome, linuxExecutableCandidates, windowsExecutableCandidates, xdgDir } from "./host-executables.mjs";
import { inspectMedia } from "./doctor-media.mjs";
import { registeredExecutables } from "./windows-host-install.mjs";
import { inspectCursorBundle, parseCursorSemver, readObject } from "./cursor-bundle.mjs";

function inspectTheme(directory, platform) {
  const state = readObject(path.join(directory, "state.json"));
  if (typeof state === "string") return state;
  if (state.cleared != null && typeof state.cleared !== "boolean") return "invalid";
  if (state.cleared === true) return "cleared";
  return state.wallpaper == null ? "default" : inspectMedia(state.wallpaper, platform);
}

function isSafeManagedFile(file) {
  return typeof file === "string" && Boolean(file) && !/[\\/:]/.test(file) && file !== "." && file !== "..";
}

// BackgroundStore initialization creates files. Only inspect the existing active manifest.
function inspectActive(directory, platform) {
  const active = path.join(directory, "active");
  const manifest = readObject(path.join(active, "background.json"));
  if (typeof manifest === "string") return manifest;
  if (manifest.schema !== "beauticode.background/v1") return "invalid";
  const bg = manifest.background;
  if (bg === null) return "empty";
  if (!["image", "video"].includes(bg?.type)) return "invalid";
  if (bg.type === "video" && bg.image != null && !isSafeManagedFile(bg.image)) return "invalid";
  let primary;
  if (bg.source?.kind === "local") {
    primary = inspectMedia(bg.source.path, platform);
  } else {
    if (bg.source != null && bg.source.kind !== "managed") return "invalid";
    const file = bg.source ? bg.source.file : bg[bg.type];
    if (!isSafeManagedFile(file)) return "invalid";
    primary = inspectMedia(path.join(active, file), platform);
  }
  if (primary !== "present") return primary;
  if (bg.type === "video" && bg.image != null) {
    return inspectMedia(path.join(active, bg.image), platform);
  }
  return "present";
}

function workBuddyBarVersion(root) {
  const file = path.join(root, "packages/adapter-workbuddy/dist/background-bar.js");
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    return /^export const BACKGROUND_BAR_VERSION = ['"](v\d{1,4}\.\d{1,4})['"];/m.exec(fs.readFileSync(file, "utf8"))?.[1] ?? null;
  } catch { return null; }
}

// Expand only the package's known source directories. Never enumerate the
// user's runtime tree or compare logs, ownership receipts and installer files.
function runtimeHelpers(host, bundled) {
  const codex = host === "codex";
  const wb = host === "workbuddy";
  const directories = codex
    ? ["vendor/adapter-codex", "vendor/adapter-codex/renderer", "vendor/core"]
    : ["packages/core/dist", "packages/adapter-" + host + "/dist",
      ...(wb ? [] : ["packages/adapter-desktop-cdp/dist"])];
  const files = codex
    ? ["health.mjs", "lifecycle.mjs", "task-wiring.mjs", "quick-launch.mjs", "portable-runtime.mjs", "xdg-autostart.mjs",
      "guardian-command.mjs", "guardian-process.mjs", "guardian-lock.mjs", "guardian-handoff.mjs", "windows-upgrade.mjs"]
    : wb
      ? ["scripts/quick-launch.mjs", "scripts/guardian-process.mjs", "scripts/wb-startup-media.mjs",
        "scripts/wb-runner-log.mjs", "scripts/wb-theme-name-diagnostic.mjs", "packages/beauticode-desktop/src/windows-host-install.mjs"]
      : ["scripts/quick-launch.mjs", "scripts/portable-runtime.mjs", "scripts/xdg-autostart.mjs"];
  if (host === "cursor") files.push("packages/beauticode-desktop/src/cursor-bundle.mjs");
  const helpers = files.filter(rel => fs.existsSync(path.join(bundled, rel)));
  for (const dir of directories) {
    const folder = path.join(bundled, dir);
    if (!fs.existsSync(folder)) continue;
    if (!fs.lstatSync(folder).isDirectory()) return null;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!/\.(?:js|css)$/.test(entry.name)) continue;
      if (!entry.isFile() || helpers.length >= 512) return null;
      helpers.push(dir + "/" + entry.name);
    }
  }
  return helpers;
}

function compareRuntime(root, bundled, files, host) {
  let differs = false;
  let helpers;
  try { helpers = runtimeHelpers(host, bundled); } catch { return "unknown"; }
  if (!helpers) return "unknown";
  const directories = new Set();
  for (const dir of [path.dirname(path.dirname(root)), path.dirname(root), root]) {
    try {
      if (!fs.lstatSync(dir).isDirectory()) return "invalid";
      directories.add(dir);
    } catch (error) {
      return ["ENOENT", "ENOTDIR"].includes(error.code) ? "missing" : "unknown";
    }
  }
  for (const relative of new Set([...files, ...helpers])) {
    try {
      let dir = root;
      for (const component of relative.split("/").slice(0, -1)) {
        dir = path.join(dir, component);
        if (directories.has(dir)) continue;
        if (!fs.lstatSync(dir).isDirectory()) return "invalid";
        directories.add(dir);
      }
      const current = path.join(root, relative);
      const stat = fs.lstatSync(current);
      if (!stat.isFile() || !stat.size) return "missing";
      const source = path.join(bundled, relative);
      const expected = fs.lstatSync(source);
      if (!expected.isFile() || expected.size > 4 * 1024 * 1024) return "unknown";
      if (stat.size !== expected.size ||
          !fs.readFileSync(current).equals(fs.readFileSync(source))) differs = true;
    } catch (error) {
      if (error.code === "ENOENT" && !files.includes(relative)) return "different";
      return ["ENOENT", "ENOTDIR"].includes(error.code) ? "missing" : "unknown";
    }
  }
  return differs ? "different" : "matched";
}

// The stored Windows record is only a hint. Reject device/network paths,
// redirected parents, non-files and a different final executable name.
function localCursorRecord(file, realpath) {
  if (typeof file !== "string" || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) ||
      file.includes("\0") || file.split(/[\\/]/).includes("..") ||
      path.basename(file).toLowerCase() !== "cursor.exe") return null;
  if (process.platform === "win32" && (!/^[A-Za-z]:[\\/]/.test(file) || file.slice(2).includes(":"))) return null;
  try {
    const root = path.parse(file).root;
    let current = root;
    for (const part of path.relative(root, file).split(path.sep)) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (current === path.resolve(file) ? !stat.isFile() : !stat.isDirectory())) return null;
    }
    const resolved = realpath(file);
    if (!path.isAbsolute(resolved) || /^[\\/]{2}/.test(resolved) ||
        path.basename(resolved).toLowerCase() !== "cursor.exe") return null;
    return resolved;
  } catch { return null; }
}

/**
 * Cursor 3.x official release builds check Electron's inspect fuse and refuse
 * to launch with --remote-debugging-port ("Release builds don't allow debugger
 * switches"). Detect this read-only from the effective installed app bundle
 * without spawning Cursor. Older (<3.x), dev/prerelease, unknown-version, or
 * multi-install setups with a usable build stay inconclusive so the regular
 * read-only health probe decides.
 */
export function inspectCursorCdpRestriction(options) {
  const { env = {}, home = "", platform = process.platform } = options || {};
  const existsFn = options?.exists || fs.existsSync;
  const realpathFn = options?.realpath || fs.realpathSync.native;
  const linux = platform === "linux";
  const local = env.LOCALAPPDATA || (linux ? xdgDir(env, "XDG_DATA_HOME", home, [".local", "share"]) : path.join(home, "AppData", "Local"));
  const base = path.join(local, "beautiCode");
  const canonicalKey = (file) => {
    let resolved;
    try { resolved = path.resolve(realpathFn(file)); }
    catch { resolved = path.resolve(file); }
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  // The adapter appends the record to its normal candidates. It is not an
  // exclusive selection, so one blocked record cannot mask a usable install.
  const candidates = [];
  const record = linux ? null : readObject(path.join(base, "hosts", "cursor", "executable.json"));
  if (
    record &&
    typeof record === "object" &&
    record.schema === "beauticode.host-executable/v1" &&
    record.host === "cursor" &&
    typeof record.path === "string"
  ) {
    const file = localCursorRecord(record.path, realpathFn);
    if (file) candidates.push(file);
  }

  if (!linux && typeof options?.queryRegistered === "function") {
    const registered = registeredExecutables("cursor", {
      query: options.queryRegistered,
      exists: existsFn,
      realpath: realpathFn,
    });
    candidates.push(...registered);
  }
  candidates.push(...(linux ? linuxExecutableCandidates("cursor", env, home) : windowsExecutableCandidates("cursor", env, home)));

  const seen = new Set();
  const validInstalls = [];
  for (const exe of candidates) {
    if (!exe) continue;
    const key = canonicalKey(exe);
    if (seen.has(key)) continue;
    seen.add(key);
    const inspected = inspectCursorBundle(exe, existsFn, realpathFn);
    if (inspected) validInstalls.push(inspected);
  }

  if (validInstalls.length === 0) return {};
  if (validInstalls.length === 1) {
    const [only] = validInstalls;
    return {
      cdpBlockedByClient: only.blocked,
      ...(only.clientVersion ? { clientVersion: only.clientVersion } : {}),
    };
  }
  // Multiple distinct Cursor installs exist:
  // only assert CLIENT_CDP_DISABLED if every discovered install is confirmed blocked.
  const allBlocked = validInstalls.every((item) => item.blocked);
  const firstVersion = validInstalls.find((item) => item.clientVersion)?.clientVersion ?? null;
  return {
    cdpBlockedByClient: allBlocked,
    ...(allBlocked && firstVersion ? { clientVersion: firstVersion } : {}),
  };
}

/** Only return fixed states and validated version identifiers, never saved content. */
export function inspectDoctorFiles(host, options) {
  const { env, home, platform, runtimeRoot } = options;
  const linux = platform === "linux";
  const local = env.LOCALAPPDATA || (linux ? xdgDir(env, "XDG_DATA_HOME", home, [".local", "share"]) : path.join(home, "AppData", "Local"));
  const base = path.join(local, "beautiCode");
  if (host === "dsh") {
    const { version } = inspectDshInstallation(options);
    return {
      runtimeVersion: /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) ? version : null,
      runtime: version ? "plugin" : "unknown",
      theme: inspectActive(path.join(env.BEAUTICODE_DATA_ROOT || (env.LOCALAPPDATA ? base : path.join(home, ".beauticode")), "hosts", host), platform),
    };
  }
  const codex = host === "codex";
  const wb = host === "workbuddy";
  const config = linux ? xdgDir(env, "XDG_CONFIG_HOME", home, [".config"]) : env.APPDATA || path.join(home, "AppData", "Roaming");
  // The Codex session uses core's XDG store on Linux even with a Windows-style launcher override.
  const store = codex && linux ? path.join(xdgDir(env, "XDG_DATA_HOME", home, [".local", "share"]), "beautiCode") : base;
  const hostDir = path.join(store, "hosts", host);
  const theme = codex ? inspectActive(hostDir, platform) : inspectTheme(wb ? path.join(config, "beauticode") : hostDir, platform);
  const name = codex ? "codex-plugin" : host;
  const directory = codex ? codexPluginHome(options) : path.join(base, "runtime", name);
  const pointer = readObject(path.join(directory, "current.json"));
  const entry = codex ? "codex-watchdog.mjs" : wb ? "scripts/wb-cdp-runner.mjs" : "scripts/desktop-cdp-runner.mjs";
  if (pointer === "absent") return { theme, runtime: "missing", runtimeVersion: null };
  if (pointer.schema !== "beauticode.runtime/v1" || pointer.host !== name ||
      pointer.entrypoint !== entry || typeof pointer.version !== "string" ||
      !/^v-\d{10,16}-\d{1,10}-[0-9a-f]{8}$/.test(pointer.version)) {
    return { theme, runtime: "invalid", runtimeVersion: null };
  }
  const files = codex ? [entry, "watch-host.mjs", "vendor/adapter-codex/index.js", "vendor/adapter-codex/renderer/background-runtime.js"]
    : [entry, "packages/core/dist/media-health.js", "packages/adapter-" + host + "/dist/index.js",
      wb ? "packages/adapter-workbuddy/dist/contract.js" : "packages/adapter-desktop-cdp/dist/runtime.js"];
  const active = path.join(directory, "versions", pointer.version);
  const bundled = path.join(runtimeRoot, codex || wb ? host : "desktop");
  if (wb) files.push("packages/adapter-workbuddy/dist/background-bar.js");
  const runtime = compareRuntime(active, bundled, files, host);
  // Snapshot IDs contain an installation timestamp and PID. Report only
  // explicit component versions from the selected snapshot, never its ID.
  return { theme, runtime, runtimeVersion: wb ? workBuddyBarVersion(active) : null,
    ...(wb ? { bundledBarVersion: workBuddyBarVersion(bundled) } : {}) };
}

// Filesystem APIs can block on unavailable volumes. Bound native Windows
// bundle inspection as a single operation; no path is placed on argv.
const probeFile = fileURLToPath(import.meta.url);
export function probeCursorCdpRestriction(options, spawn = spawnSync) {
  const { platform, home, env = {}, queryRegistered } = options;
  if (platform !== "win32" || process.platform !== "win32" ||
      (options.exists && options.exists !== fs.existsSync)) return inspectCursorCdpRestriction(options);
  const result = spawn(process.execPath, [probeFile, "--cursor-bundle"], {
    input: JSON.stringify({
      home, platform, records: queryRegistered?.() ?? [],
      env: {LOCALAPPDATA: env.LOCALAPPDATA, ProgramFiles: env.ProgramFiles, "ProgramFiles(x86)": env["ProgramFiles(x86)"]},
    }),
    windowsHide: true, encoding: "utf8", timeout: 4000, killSignal: "SIGKILL", maxBuffer: 4096,
  });
  if (result.error || result.status !== 0) return {};
  try {
    const evidence = JSON.parse(result.stdout);
    if (typeof evidence?.cdpBlockedByClient !== "boolean") return {};
    const version = parseCursorSemver(evidence.clientVersion);
    if (evidence.cdpBlockedByClient && (!version || version.prerelease || version.major < 3)) return {};
    return { cdpBlockedByClient: evidence.cdpBlockedByClient, ...(version ? {clientVersion: version.version} : {}) };
  } catch { return {}; }
}

if (process.argv[1] === probeFile && process.argv[2] === "--cursor-bundle") {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(inspectCursorCdpRestriction({ ...input, queryRegistered: () => input.records })));
}
