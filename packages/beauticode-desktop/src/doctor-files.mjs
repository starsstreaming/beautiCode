import fs from "node:fs";
import path from "node:path";
import { inspectDshInstallation } from "./dsh-installation.mjs";
import { codexPluginHome, xdgDir } from "./host-executables.mjs";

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

function inspectMedia(file, platform) {
  if (typeof file !== "string" || !file || file.includes("\0")) return "invalid";
  // Never probe UNC, device, URL or relative paths supplied by saved state.
  if (platform === "win32" ? !/^[a-z]:[\\/]/i.test(file) : !/^\/[^/]/.test(file)) return "unknown";
  if (platform === "win32" && /[\\/](?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$|[\\/])/i.test(file)) return "unknown";
  try {
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink()) return "unknown";
    return info.isFile() && info.size > 0 ? "present" : "invalid-media";
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(error.code) ? "missing" : "unknown";
  }
}

function inspectTheme(directory, platform) {
  const state = readObject(path.join(directory, "state.json"));
  if (typeof state === "string") return state;
  if (state.cleared != null && typeof state.cleared !== "boolean") return "invalid";
  if (state.cleared === true) return "cleared";
  return state.wallpaper == null ? "default" : inspectMedia(state.wallpaper, platform);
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
  if (bg.source?.kind === "local") return inspectMedia(bg.source.path, platform);
  if (bg.source != null && bg.source.kind !== "managed") return "invalid";
  const file = bg.source ? bg.source.file : bg[bg.type];
  if (typeof file !== "string" || !file || /[\\/:]/.test(file) || file === "." || file === "..") return "invalid";
  return inspectMedia(path.join(active, file), platform);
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
  const hostDir = path.join(base, "hosts", host);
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
