import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { withPointerLock } from "./control-pointer-lock.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTROL_CENTER_POINTER_SCHEMA = "beauticode.control-center-package/v1";

// Multiple CLI invocations can share a Windows profile but use distinct
// DSH_HOME roots. Persist identities, never follow paths read from the pointer.
function dshOwner(options) {
  const home = options.env?.DSH_HOME || path.join(options.home || os.homedir(), ".dsh");
  let dir = path.resolve(home);
  try { dir = fs.realpathSync.native(dir); } catch { /* a removed home is identified by its path */ }
  return crypto.createHash("sha256").update(process.platform === "win32" ? dir.toLowerCase() : dir).digest("hex");
}

const generation = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function owners(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const { dshOwners = [], dshGenerations: ids, installationId } = record;
  if (installationId !== undefined && !generation(installationId)) return null;
  if (!Array.isArray(dshOwners) || new Set(dshOwners).size !== dshOwners.length ||
      !dshOwners.every(id => typeof id === "string" && /^[0-9a-f]{64}$/.test(id))) return null;
  // Earlier v1 pointers have only the array. Never infer an unchanged
  // registration across an install if the original identity is missing.
  if (ids !== undefined && (!installationId || !ids || typeof ids !== "object" ||
      Array.isArray(ids) || Object.keys(ids).length !== dshOwners.length ||
      new Set(Object.values(ids)).size !== dshOwners.length ||
      !dshOwners.every(id => generation(ids[id])))) return null;
  return new Map(dshOwners.map(id => [id, ids?.[id]]));
}

function packageFields({ dshOwners, dshGenerations, installationId, updatedAt, ...fields }) {
  return fields;
}

function compatibleUpdate(previous, before, record, active, owner) {
  if (previous.schema !== CONTROL_CENTER_POINTER_SCHEMA || !generation(previous.installationId) ||
      !isDeepStrictEqual(packageFields(previous), packageFields(record))) return false;
  if (previous.installationId === record.installationId) {
    // A removal can only subtract registrations, including the last DSH
    // owner while an unrelated desktop host is also being uninstalled.
    return previous.updatedAt === record.updatedAt && active.size < before.size &&
      [...active].every(([id, token]) => before.has(id) && before.get(id) === token);
  }
  // A concurrent install may register a different home. Only retire the
  // exact home captured before the child ran, never a reinstallation of it.
  return owner && before.get(owner) && before.get(owner) === active.get(owner) &&
    typeof record.updatedAt === "string" && Number.isFinite(Date.parse(record.updatedAt));
}

// Windows may preserve different spellings of the same local path. Verify
// the file IDs too, since a Windows directory can opt into case sensitivity.
function samePackagePath(stored, local) {
  if (stored === local) return true;
  if (process.platform !== "win32" || typeof stored !== "string" ||
      !/^[a-z]:\\/i.test(local) || stored.toLowerCase() !== local.toLowerCase()) return false;
  const a = fs.statSync(stored, { bigint: true });
  const b = fs.statSync(local, { bigint: true });
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

function publishPointer(file, payload) {
  const bytes = JSON.stringify(payload, null, 2) + "\n";
  if (Buffer.byteLength(bytes) > 65_536) throw new Error("Control Center pointer exceeds the reader limit");
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, bytes); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* keep the original error */ }
    throw error;
  }
}

/** Capture ownership before the child runs. Recheck it under the lock after a successful uninstall. */
export function preparePointerRemoval(options) {
  const root = beauticodeLocalRoot(options);
  const dir = path.join(root, "control-center");
  const file = path.join(dir, "package.json");
  const src = path.resolve(options.srcDir || here);
  const ready = () => [root, dir].every(d => fs.lstatSync(d).isDirectory());
  try {
    const cli = resolveDesktopCliBin(src, options.platform);
    if (!cli || !ready()) return null;
    const st = fs.lstatSync(file, { bigint: true });
    if (!st.isFile() || st.size > 65_536n || st.nlink !== 1n) return null;
    const raw = fs.readFileSync(file, "utf8");
    const p = JSON.parse(raw);
    if (!samePackagePath(p?.srcDir, src) || !samePackagePath(p.cliPath, cli) ||
        typeof p.updatedAt !== "string" || !Number.isFinite(Date.parse(p.updatedAt))) return null;
    const current = p.schema === CONTROL_CENTER_POINTER_SCHEMA && samePackagePath(p.packageRoot, path.dirname(src));
    const legacy = !Object.hasOwn(p, "schema") && !Object.hasOwn(p, "packageRoot") && p.nodePath === process.execPath;
    const before = owners(p);
    if ((!current && !legacy) || !before) return null;
    const owner = options.host === "dsh" && dshOwner(options);
    return ({ dshStillUsed, stillUsed }) => {
      if (dshStillUsed) return false;
      try {
        if (!ready()) return false;
        return withPointerLock(root, () => {
          const latest = fs.lstatSync(file, { bigint: true });
          if (!latest.isFile() || latest.nlink !== 1n || latest.size > 65_536n) return false;
          const text = fs.readFileSync(file, "utf8");
          const record = JSON.parse(text);
          const active = owners(record);
          if (!active) return false;
          if (latest.dev !== st.dev || latest.ino !== st.ino || text !== raw) {
            if (!compatibleUpdate(p, before, record, active, owner)) return false;
          }
          const dropped = owner && active.delete(owner);
          if (stillUsed || active.size) {
            if (dropped) publishPointer(file, {
              ...record, dshOwners: [...active.keys()],
              ...(record.dshGenerations && { dshGenerations: Object.fromEntries(active) }),
            });
            return false;
          }
          fs.unlinkSync(file);
          // Leave user state and repair receipts alone.
          try { fs.rmdirSync(dir); } catch { /* keep nonempty or locked directories */ }
          return true;
        });
      } catch { return false; }
    };
  } catch { return null; }
}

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
    const ensureDir = directory => {
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      return fs.lstatSync(directory).isDirectory();
    };
    if (!ensureDir(root)) return null;
    return withPointerLock(root, () => {
      if (!ensureDir(dir)) return null;
      const existing = fs.lstatSync(pointerFile, { throwIfNoEntry: false });
      let active = new Map();
      if (existing) {
        if (!existing.isFile() || existing.nlink !== 1 || existing.size > 65_536) return null;
        const previous = JSON.parse(fs.readFileSync(pointerFile, "utf8"));
        if (Object.hasOwn(previous, "schema") && previous.schema !== CONTROL_CENTER_POINTER_SCHEMA) return null;
        active = owners(previous);
        if (!active) return null;
      }
      for (const [id, token] of active) {
        if (!token) active.set(id, crypto.randomUUID());
      }
      if (options.host === "dsh") active.set(dshOwner(options), crypto.randomUUID());
      publishPointer(pointerFile, {
        schema: CONTROL_CENTER_POINTER_SCHEMA,
        installationId: crypto.randomUUID(),
        ...(active.size ? { dshOwners: [...active.keys()], dshGenerations: Object.fromEntries(active) } : {}),
        packageRoot: path.resolve(srcDir, ".."),
        srcDir,
        cliPath,
        updatedAt: new Date().toISOString(),
      });
      return pointerFile;
    });
  } catch {
    return null;
  }
}
