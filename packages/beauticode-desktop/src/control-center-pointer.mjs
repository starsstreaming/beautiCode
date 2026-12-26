import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTROL_CENTER_POINTER_SCHEMA = "beauticode.control-center-package/v1";

export function beauticodeLocalRoot(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  if (platform === "linux") {
    const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : path.join(home, ".local", "share");
    return path.join(xdg, "beautiCode");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "beautiCode");
  }
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return path.join(local, "beautiCode");
}

export function resolveDesktopCliBin(srcDir = here, platform = process.platform) {
  if (!srcDir) return null;
  const pkgRoot = path.resolve(srcDir, "..");
  const candidates = platform === "linux"
    ? [
        path.join(pkgRoot, "bin", "beauticode-linux.mjs"),
        path.resolve(pkgRoot, "..", "beauticode-linux", "bin", "beauticode-linux.mjs"),
        path.join(pkgRoot, "bin", "beauticode-desktop.mjs"),
      ]
    : [
        path.join(pkgRoot, "bin", "beauticode-desktop.mjs"),
        path.join(pkgRoot, "bin", "beauticode-linux.mjs"),
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Record the current beauticode-desktop / beauticode-linux package location so
 * installed host guardians running outside the npm package tree can still load
 * doctor, recovery, and repair helpers. Best-effort and atomic. The OS-provided
 * data parent and the package installation are trusted; refuse links at the
 * application root, control-center directory or pointer itself. This is not
 * an isolation boundary against another process able to write as the user.
 */
export function writeControlCenterPackagePointer(options = {}) {
  try {
    const srcDir = path.resolve(options.srcDir || here);
    const platform = options.platform || process.platform;
    if (
      !fs.existsSync(path.join(srcDir, "index.mjs")) ||
      !fs.existsSync(path.join(srcDir, "control-actions.mjs"))
    ) {
      return null;
    }
    const cliPath = resolveDesktopCliBin(srcDir, platform);
    if (!cliPath) return null;

    const root = beauticodeLocalRoot(options);
    const dir = path.join(root, "control-center");
    const pointerFile = path.join(dir, "package.json");

    fs.mkdirSync(path.dirname(root), { recursive: true });
    for (const directory of [root, dir]) {
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      const st = fs.lstatSync(directory);
      if (!st.isDirectory() || st.isSymbolicLink()) return null;
    }
    try {
      const existing = fs.lstatSync(pointerFile);
      if (existing.isSymbolicLink() || !existing.isFile()) return null;
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }

    const payload = {
      schema: CONTROL_CENTER_POINTER_SCHEMA,
      packageRoot: path.resolve(srcDir, ".."),
      srcDir,
      cliPath,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${pointerFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, pointerFile);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    return pointerFile;
  } catch {
    return null;
  }
}
