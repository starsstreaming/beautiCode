import fs from "node:fs";
import path from "node:path";
import { inspectDshInstallation } from "./dsh-installation.mjs";
import { codexPluginHome, linuxExecutableCandidates, windowsExecutableCandidates, xdgDir } from "./host-executables.mjs";
import { inspectMedia } from "./doctor-media.mjs";
import { resolveRegisteredExecutable } from "./windows-host-install.mjs";

function readObject(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return "invalid";
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : "invalid";
  } catch (error) {
    return error.code === "ENOENT" ? "absent" : "invalid";
  }
}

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

function compareRuntime(root, bundled, files) {
  let differs = false;
  for (const relative of files) {
    try {
      const current = path.join(root, relative);
      const stat = fs.lstatSync(current);
      if (!stat.isFile() || !stat.size) return "missing";
      const source = path.join(bundled, relative);
      if (stat.size !== fs.statSync(source).size ||
          !fs.readFileSync(current).equals(fs.readFileSync(source))) differs = true;
    } catch (error) {
      return ["ENOENT", "ENOTDIR"].includes(error.code) ? "missing" : "unknown";
    }
  }
  return differs ? "different" : "matched";
}

function readHeadText(file, maxBytes = 65536) {
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(file, "r");
    const read = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseCursorSemver(raw) {
  if (typeof raw !== "string") return null;
  const version = raw.trim();
  if (!version || version.length > 123) return null;

  const match = /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})(?:-([0-9A-Za-z.-]{1,40}))?(?:\+([0-9A-Za-z.-]{1,64}))?$/.exec(version);
  if (!match) return null;

  const prerelease = match[4] ?? null;
  if (prerelease?.split(".").some((id) => !id || /^0[0-9]+$/.test(id))) return null;

  const build = match[5] ?? null;
  if (build?.split(".").some((id) => !id)) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build,
    version,
  };
}

function inspectCursorBundle(exe, existsFn, realpathFn) {
  if (!exe || !existsFn(exe)) return null;
  const dirs = [];
  if (typeof realpathFn === "function") {
    try {
      const real = realpathFn(exe);
      if (real) {
        const realDir = path.dirname(real);
        if (!dirs.includes(realDir)) dirs.push(realDir);
        const parentDir = path.dirname(realDir);
        if (parentDir !== realDir && !dirs.includes(parentDir)) dirs.push(parentDir);
      }
    } catch { /* ignore unreadable realpath */ }
  }
  const rawDir = path.dirname(exe);
  if (!dirs.includes(rawDir)) dirs.push(rawDir);
  let dir = null;
  let head = null;
  for (const candidateDir of dirs) {
    const mainJs = path.join(candidateDir, "resources", "app", "out", "main.js");
    const candidateHead = readHeadText(mainJs, 65536);
    if (candidateHead) {
      dir = candidateDir;
      head = candidateHead;
      break;
    }
  }
  if (!dir || !head) return { exe, blocked: false, clientVersion: null };
  const pkg = readObject(path.join(dir, "resources", "app", "package.json"));
  const product = readObject(path.join(dir, "resources", "app", "product.json"));
  // Missing metadata may fall back to product.json. An invalid primary
  // version (including null or a number) is not evidence of a release.
  const hasPrimary = pkg === "invalid" || Object.hasOwn(pkg, "version");
  const productParsed = parseCursorSemver(product.version);
  const parsed = hasPrimary ? parseCursorSemver(pkg.version) : productParsed;
  const hasConflictingMetadata = product === "invalid" || (Object.hasOwn(product, "version") && (
    !productParsed || productParsed.prerelease ||
    productParsed.major !== parsed?.major || productParsed.minor !== parsed?.minor ||
    productParsed.patch !== parsed?.patch
  ));
  const hasBlockEvidence =
    head.includes("Release builds don't allow debugger switches") &&
    head.includes("remote-debugging-port");
  // Any semver prerelease tag (including -dev, -rc.1, -preview.2, -beta, -nightly,
  // with or without +build metadata) lacks definitive final-release evidence;
  // build metadata alone (+build.5) does NOT make a final release a prerelease.
  const isPrerelease = Boolean(parsed?.prerelease);
  const isNonStableProduct = Boolean(
    product &&
    typeof product === "object" &&
    (product.isDev === true ||
      product.release === false ||
      (typeof product.quality === "string" &&
        !/^(?:stable|release|prod|production)$/i.test(product.quality.trim()))),
  );
  // Only confirm CLIENT_CDP_DISABLED when the effective install is a known
  // Cursor 3.x+ final official release build carrying the debugger-switch gate.
  const blocked = Boolean(
    hasBlockEvidence &&
    !hasConflictingMetadata &&
    parsed &&
    parsed.major >= 3 &&
    !isPrerelease &&
    !isNonStableProduct,
  );
  return {
    exe,
    blocked,
    clientVersion: parsed ? parsed.version : null,
  };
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

  // A verified executable.json identifies the effective installation directly.
  const record = readObject(path.join(base, "hosts", "cursor", "executable.json"));
  if (
    record &&
    typeof record === "object" &&
    record.schema === "beauticode.host-executable/v1" &&
    record.host === "cursor" &&
    typeof record.path === "string"
  ) {
    const pinned = inspectCursorBundle(record.path, existsFn, realpathFn);
    if (pinned) {
      return {
        cdpBlockedByClient: pinned.blocked,
        ...(pinned.clientVersion ? { clientVersion: pinned.clientVersion } : {}),
      };
    }
  }

  const candidates = [];
  if (!linux && typeof options?.queryRegistered === "function") {
    const registered = resolveRegisteredExecutable("cursor", {
      query: options.queryRegistered,
      exists: existsFn,
      realpath: realpathFn,
    });
    if (registered) candidates.push(registered);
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
  // Multiple distinct Cursor installs exist without a pinned executable.json:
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
  const runtime = compareRuntime(active, bundled, files);
  // Snapshot IDs contain an installation timestamp and PID. Report only
  // explicit component versions from the selected snapshot, never its ID.
  return { theme, runtime, runtimeVersion: wb ? workBuddyBarVersion(active) : null,
    ...(wb ? { bundledBarVersion: workBuddyBarVersion(bundled) } : {}) };
}
