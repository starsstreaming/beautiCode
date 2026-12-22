import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { BackgroundStore } from "./background-store.js";
import type { DataPaths } from "./paths.js";

const journalName = ".library-pending";
const backupPattern = /^library-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function directory(file: string) {
  const state = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (state && (!state.isDirectory() || state.isSymbolicLink())) throw new Error("Unsafe library directory.");
  return Boolean(state);
}

export async function pendingLibrary(paths: DataPaths) {
  return directory(path.join(paths.root, journalName));
}

// Never create an empty saved/ over an interrupted promotion. An older
// client may have added data in the meantime, in which case preserve both.
export async function recoverLibrary(paths: DataPaths) {
  if (!await pendingLibrary(paths)) return;
  const pending = path.join(paths.root, journalName);
  const entries = await fs.readdir(pending);
  const id = entries[0];
  if (!id || entries.length !== 1 || !backupPattern.test(id)) throw new Error("Invalid library journal.");
  const tx = path.join(pending, id);
  const backup = path.join(paths.snapshotsDir, id);
  if (!await directory(tx) || !await directory(paths.snapshotsDir)) throw new Error("Missing library transaction.");
  const old = await directory(backup);
  const staged = await directory(path.join(tx, "next"));
  if (!await directory(paths.savedDir)) {
    if (!old) throw new Error("Original library unavailable.");
    await fs.rename(backup, paths.savedDir);
  } else if (old && staged) {
    // A v1 reader can recreate an empty saved/ between the two renames.
    // Never replace a non-empty directory created since the interruption.
    await fs.rmdir(paths.savedDir);
    await fs.rename(backup, paths.savedDir);
  }
  // Move out of the journal slot atomically. Never recurse into a journal
  // supplied by another process while reclaiming a failed transaction.
  if (!await directory(paths.stagingDir)) throw new Error("Missing staging directory.");
  await fs.rename(pending, path.join(paths.stagingDir, "recovered-" + randomUUID()));
}

async function digest(file: string) {
  const hash = createHash("sha256");
  const handle = await fs.open(file, "r");
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

// The library consists of one directory per theme with regular files only.
// Copy on write where the filesystem supports it, never mutate a hard link.
async function inspectLibrary(root: string, store: BackgroundStore, copy?: string) {
  if (!await directory(root)) throw new Error("Missing saved library.");
  const ids = await fs.readdir(root);
  if (ids.length > store.maxSavedThemes) throw new Error("Saved theme limit exceeded.");
  let bytes = 0;
  for (const id of ids) {
    const dir = path.join(root, id);
    if (!await directory(dir)) throw new Error("Missing theme directory.");
    if (copy) await fs.mkdir(path.join(copy, id));
    const files = await fs.readdir(dir);
    if (files.length > 32) throw new Error("Unexpected theme file count.");
    for (const name of files) {
      const file = path.join(dir, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe saved theme entry.");
      if (name === "theme.json" || name === "background.json") {
        if (stat.size > 256 * 1024) throw new Error("Theme metadata too large.");
        const record = JSON.parse(await fs.readFile(file, "utf8"));
        if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid theme record.");
      } else {
        bytes += stat.size;
        if (bytes > store.maxSavedBytes) throw new Error("Saved theme storage limit exceeded.");
      }
      if (copy) {
        const target = path.join(copy, id, name);
        await fs.copyFile(file, target, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
        if (await digest(file) !== await digest(target)) throw new Error("Library copy verification failed.");
      }
    }
  }
}

/** Prepare an isolated, verified v1 copy. Keep the original as a restorable snapshot. */
export async function mutateLibrary<T>(store: BackgroundStore, change: (dir: string) => Promise<T>): Promise<T> {
  return store.withExclusiveMutation(async () => {
    await store.init();
    const paths = store.paths;
    if (!await directory(paths.snapshotsDir) || !await directory(paths.stagingDir)) throw new Error("Unsafe library layout.");
    const id = "library-" + randomUUID();
    const staging = await fs.mkdtemp(path.join(paths.stagingDir, "library-"));
    const next = path.join(staging, id, "next");
    const pending = path.join(paths.root, journalName);
    const backup = path.join(paths.snapshotsDir, id);
    try {
      await fs.mkdir(next, { recursive: true });
      await inspectLibrary(paths.savedDir, store, next);
      const result = await change(next);
      await inspectLibrary(next, store);
      await fs.rename(staging, pending);
      try {
        await fs.rename(paths.savedDir, backup);
        await fs.rename(path.join(pending, id, "next"), paths.savedDir);
      } catch (error) {
        await recoverLibrary(paths);
        throw error;
      }
      // The second rename commits. A cleanup failure must not report that
      // the mutation failed and invite a duplicate retry.
      await fs.rename(pending, staging).catch(() => {});
      return result;
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  });
}
