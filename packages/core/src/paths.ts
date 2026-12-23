import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { pendingLibrary, recoverLibrary } from "./library-transaction.js";
import {
  ACTIVE_DIR_NAME,
  COMMIT_MARKER_NAME,
  COMMIT_MARKER_STALE_MS,
  MANIFEST_NAME,
  RUNTIME_MEDIA_DIR_NAME,
  SAVED_DIR_NAME,
  SCHEMA_ID,
  SNAPSHOTS_DIR_NAME,
  STAGING_DIR_NAME,
} from "./constants.js";

const DATA_ROOT_MARKER_NAME = ".beauticode-root.json";
const DATA_ROOT_SCHEMA = "beauticode.data-root/v1";

export function defaultDataRoot(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "beautiCode");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "beautiCode");
  }
  const xdg = process.env.XDG_DATA_HOME;
  const base = xdg && path.isAbsolute(xdg)
    ? xdg
    : path.join(os.homedir(), ".local", "share");
  return path.join(base, "beautiCode");
}

export type HostDataNamespace = "codex" | "dsh" | "workbuddy" | "cursor" | "doubao" | "doubaowork";

/** Keep host state separate while retaining one user-visible beautiCode root. */
export function hostDataRoot(
  host: HostDataNamespace,
  root: string = defaultDataRoot(),
): string {
  return path.join(path.resolve(root), "hosts", host);
}

const LEGACY_MIGRATION_ENTRIES = [
  ACTIVE_DIR_NAME,
  SAVED_DIR_NAME,
  SNAPSHOTS_DIR_NAME,
  RUNTIME_MEDIA_DIR_NAME,
  "logs",
] as const;

async function copyLegacyTree(source: string, destination: string): Promise<void> {
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) {
    throw new Error("Legacy beautiCode data must not contain symbolic links.");
  }
  if (stat.isDirectory()) {
    await fs.mkdir(destination, { recursive: true });
    for (const entry of await fs.readdir(source)) {
      await copyLegacyTree(path.join(source, entry), path.join(destination, entry));
    }
    return;
  }
  if (!stat.isFile()) throw new Error("Legacy beautiCode data contains a non-regular entry.");
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
}

async function pendingLegacyTransaction(sourceRoot: string): Promise<boolean> {
  if (await pendingLibrary(resolveDataPaths(sourceRoot))) return true;
  for (const marker of [".beauticode-commit.json", COMMIT_MARKER_NAME]) {
    let st;
    try {
      st = await fs.lstat(path.join(sourceRoot, marker));
    } catch (error) {
      if ((error as { code?: string })?.code !== "ENOENT") throw error;
      continue;
    }
    if (marker !== COMMIT_MARKER_NAME || !st.isFile() || Date.now() - st.mtimeMs <= COMMIT_MARKER_STALE_MS) return true;
    // A crash between marker and journal creation leaves an orphan. Never
    // initialize the legacy store here: initialization would delete evidence.
    const { BackgroundStore } = await import("./background-store.js");
    if (!await BackgroundStore.hasCompleteActiveTree(sourceRoot)) return true;
  }
  return false;
}

/**
 * Copy legacy shared-root media into a host namespace exactly once. The old
 * root is never moved, removed, or rewritten; an existing namespaced root is
 * left untouched so a second process cannot overwrite user state.
 */
export async function migrateLegacyDataRoot(
  legacyRoot: string,
  hostRoot: string,
): Promise<boolean> {
  const sourceRoot = path.resolve(legacyRoot);
  const destinationRoot = path.resolve(hostRoot);
  if (sourceRoot === destinationRoot) return false;
  let sourceStat;
  try {
    sourceStat = await fs.lstat(sourceRoot);
  } catch (error) {
    if ((error as { code?: string })?.code === "ENOENT") return false;
    throw error;
  }
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error("Legacy beautiCode data root must be a real directory.");
  }
  let destinationEntries: string[] = [];
  try {
    const destinationStat = await fs.lstat(destinationRoot);
    if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink()) {
      throw new Error("Host beautiCode data root must be a real directory.");
    }
    destinationEntries = await fs.readdir(destinationRoot);
  } catch (error) {
    if ((error as { code?: string })?.code !== "ENOENT") throw error;
  }
  // An initialized host no longer consumes the legacy library. Its own startup
  // must not be blocked by a pending transaction belonging to that other root.
  if (destinationEntries.length > 0) return false;
  if (await pendingLegacyTransaction(sourceRoot)) throw new Error("Recover the legacy library before migrating.");

  const available = [] as string[];
  for (const entry of LEGACY_MIGRATION_ENTRIES) {
    try {
      const stat = await fs.lstat(path.join(sourceRoot, entry));
      if (stat.isSymbolicLink()) throw new Error("Legacy beautiCode data must not contain symbolic links.");
      available.push(entry);
    } catch (error) {
      if ((error as { code?: string })?.code !== "ENOENT") throw error;
    }
  }
  if (available.length === 0) return false;
  const parent = path.dirname(destinationRoot);
  await fs.mkdir(parent, { recursive: true });
  const staging = await fs.mkdtemp(path.join(parent, ".migration-"));
  try {
    for (const entry of available) {
      await copyLegacyTree(path.join(sourceRoot, entry), path.join(staging, entry));
    }
    if (await pendingLegacyTransaction(sourceRoot)) throw new Error("Legacy library changed.");
    try {
      await fs.rmdir(destinationRoot); // Only an empty destination may be replaced.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await fs.rename(staging, destinationRoot);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  return true;
}

export interface DataPaths {
  root: string;
  activeDir: string;
  stagingDir: string;
  snapshotsDir: string;
  savedDir: string;
  runtimeMediaDir: string;
}

export function resolveDataPaths(root: string = defaultDataRoot()): DataPaths {
  const resolved = path.resolve(root);
  return {
    root: resolved,
    activeDir: path.join(resolved, ACTIVE_DIR_NAME),
    stagingDir: path.join(resolved, STAGING_DIR_NAME),
    snapshotsDir: path.join(resolved, SNAPSHOTS_DIR_NAME),
    savedDir: path.join(resolved, SAVED_DIR_NAME),
    runtimeMediaDir: path.join(resolved, RUNTIME_MEDIA_DIR_NAME),
  };
}

export async function ensureDataLayout(paths: DataPaths, locked = false): Promise<void> {
  let rootExists = true;
  try {
    const stat = await fs.lstat(paths.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("beautiCode data root must be a real directory.");
    }
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code !== "ENOENT") throw error;
    rootExists = false;
    await fs.mkdir(paths.root, { recursive: true });
  }

  const markerPath = path.join(paths.root, DATA_ROOT_MARKER_NAME);
  let markerValid = false;
  try {
    const stat = await fs.lstat(markerPath);
    if (!stat.isFile() || stat.size > 8192) throw new Error("Invalid data-root marker.");
    const raw = await fs.readFile(markerPath, "utf8");
    const marker = JSON.parse(raw) as { schema?: unknown };
    markerValid = marker?.schema === DATA_ROOT_SCHEMA;
    if (!markerValid) {
      throw new Error("beautiCode data-root ownership marker is invalid.");
    }
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code !== "ENOENT") throw error;
  }

  if (!markerValid) {
    if (!locked || await pendingLibrary(paths)) throw new Error("Missing library ownership marker.");
    const entries = rootExists ? await fs.readdir(paths.root) : [];
    const allowedLegacyEntry = (entry: string): boolean =>
      entry === ACTIVE_DIR_NAME ||
      entry === STAGING_DIR_NAME ||
      entry === SNAPSHOTS_DIR_NAME ||
      entry === SAVED_DIR_NAME ||
      entry === RUNTIME_MEDIA_DIR_NAME ||
      entry === "logs" ||
      entry === "engine-launcher.log" ||
      entry === "injector.lock" ||
      entry === "store.lock" ||
      /^\.root-[0-9a-f-]{36}\.tmp$/.test(entry) ||
      entry === "dsh-control.json" ||
      entry === "session-host.json" ||
      entry === "tray-claim.json" ||
      entry === "star-invitation" ||
      entry === "dsh-bridge.token" ||
      entry === ".beauticode-commit.json" ||
      entry === ".beauticode-commit-in-progress" ||
      entry.startsWith("active-backup-");
    let hasLegacyManifest = false;
    try {
      const raw = await fs.readFile(
        path.join(paths.activeDir, MANIFEST_NAME),
        "utf8",
      );
      const manifest = JSON.parse(raw) as { schema?: unknown };
      hasLegacyManifest = manifest?.schema === SCHEMA_ID;
    } catch {
      hasLegacyManifest = false;
    }
    if (
      entries.length > 0 &&
      !hasLegacyManifest &&
      !entries.every(allowedLegacyEntry)
    ) {
      throw new Error(
        "Refusing to adopt a non-empty directory without beautiCode data. Choose an empty --data-root.",
      );
    }
    const marker = `${JSON.stringify(
      {
        schema: DATA_ROOT_SCHEMA,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`;
    const temporary = path.join(paths.root, ".root-" + crypto.randomUUID() + ".tmp");
    try {
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(marker, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, markerPath);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code !== "EEXIST") throw error;
      const raw = await fs.readFile(markerPath, "utf8");
      const existing = JSON.parse(raw) as { schema?: unknown };
      if (existing?.schema !== DATA_ROOT_SCHEMA) {
        throw new Error("beautiCode data-root ownership marker is invalid.");
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  for (const dir of [paths.stagingDir, paths.snapshotsDir, paths.runtimeMediaDir]) {
    await fs.mkdir(dir, { recursive: true });
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Unsafe library directory.");
  }
  if (locked) {
    await recoverLibrary(paths);
    await fs.mkdir(paths.savedDir, { recursive: true });
  }
  if (!(await fs.lstat(paths.savedDir)).isDirectory()) throw new Error("Unsafe saved directory.");
}

/** True iff `candidate` is equal to or strictly inside `root`. */
export function isPathInsideRoot(root: string, candidate: string): boolean {
  const rootResolved = path.resolve(root);
  const candResolved = path.resolve(candidate);
  if (rootResolved === candResolved) return true;
  const rel = path.relative(rootResolved, candResolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function rmrf(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true });
}

export async function emptyDir(target: string): Promise<void> {
  await rmrf(target);
  await fs.mkdir(target, { recursive: true });
}

export async function copyFileAtomic(
  source: string,
  destination: string,
): Promise<void> {
  const dir = path.dirname(destination);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.copyFile(source, tmp);
  await fs.rename(tmp, destination);
}

/**
 * Snapshot helper: use a same-volume hard link to avoid copying large media,
 * with an atomic-copy fallback for filesystems that do not support links.
 */
export async function linkOrCopyFileAtomic(
  source: string,
  destination: string,
): Promise<void> {
  const dir = path.dirname(destination);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.link(source, tmp);
    await fs.rename(tmp, destination);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
    await copyFileAtomic(source, destination);
  }
}
