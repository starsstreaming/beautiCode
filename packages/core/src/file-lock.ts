import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";

export interface FileLockOwner {
  pid: number;
  nonce: string;
  startedAt: string;
  purpose?: string;
}

export interface FileLockLease {
  owner: FileLockOwner;
  release(): Promise<void>;
}

export interface AcquireFileLockOptions {
  /** A complete record eligible for faster recovery, after the PID probe returns ESRCH. */
  recoverExitedOwner?: (owner: Readonly<FileLockOwner>) => boolean;
  purpose?: string;
  staleMs?: number;
  /** Published with the nonce, never by truncating a live lease. */
  metadata?: Readonly<Record<string, string | number | boolean>>;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH is the only portable indication that the process is gone.  EPERM
    // means the process exists but cannot be inspected (for example, because
    // it belongs to another user), and an unknown error must be treated the
    // same way to avoid deleting a live owner's lock.
    return (
      !error ||
      typeof error !== "object" ||
      (error as NodeJS.ErrnoException).code !== "ESRCH"
    );
  }
}

function parseOwner(raw: string): FileLockOwner | null {
  try {
    const value = JSON.parse(raw) as Partial<FileLockOwner>;
    if (
      !Number.isInteger(value.pid) ||
      Number(value.pid) <= 0 ||
      typeof value.nonce !== "string" ||
      !/^[a-f0-9-]{16,80}$/i.test(value.nonce) ||
      typeof value.startedAt !== "string"
    ) {
      return null;
    }
    return value as FileLockOwner;
  } catch {
    return null;
  }
}

function parseOwnerPid(raw: string): number | null {
  const owner = parseOwner(raw);
  if (owner) return owner.pid;
  // Migration guard for pre-nonce injector.lock files. They cannot be safely
  // released by this implementation, but a live legacy pid must still block
  // takeover instead of creating two injectors.
  try {
    const value = JSON.parse(raw) as { pid?: unknown };
    const pid = Number(value?.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// A claimant may opt into a shorter restart grace only for an identifiable,
// exited owner. Read one small regular file and bind the bytes to that handle.
async function readRestartRecord(file: string) {
  const maximum = 4096;
  const entry = await fs.lstat(file, { bigint: true });
  const invalid = () => new Error("Unverified restart lock.");
  if (!entry.isFile() || entry.nlink !== 1n || entry.size > maximum || !entry.ino) throw invalid();
  const handle = await fs.open(file, "r");
  try {
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || current.dev !== entry.dev || current.ino !== entry.ino ||
        current.nlink !== 1n || current.size !== entry.size) throw invalid();
    const buf = Buffer.alloc(maximum + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const latest = await fs.lstat(file, { bigint: true });
    if (BigInt(bytesRead) !== current.size || latest.dev !== current.dev ||
        latest.ino !== current.ino || latest.mtimeNs !== current.mtimeNs ||
        latest.size !== current.size || latest.nlink !== 1n) throw invalid();
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isFreshOwner(
  owner: FileLockOwner | null,
  fileAgeMs: number,
  staleMs: number,
): boolean {
  if (fileAgeMs <= staleMs) return true;
  if (!owner) return false;

  // `startedAt` is the lock-record creation time, not a portable process
  // creation time. It still protects the startup window when a just-written
  // lock is observed before its owner becomes visible to process.kill().
  const startedAtMs = Date.parse(owner.startedAt);
  return Number.isFinite(startedAtMs) && Date.now() - startedAtMs <= staleMs;
}

// A pathname alone cannot protect compare-and-remove: another stale reader can
// move a new owner's file between the comparison and unlink. Keep a kernel
// reservation for the entire lease, including all recovery and release work.
// No messages are accepted. A crash releases the reservation automatically.
async function reserve(file: string, purpose: string) {
  const parent = await fs.realpath(path.dirname(file));
  const name = path.join(parent, path.basename(file)).normalize("NFC");
  const key = crypto.createHash("sha256")
    .update(process.platform === "linux" ? name : name.toLowerCase()).digest("hex");
  if (process.platform === "darwin") {
    // Darwin open(2) supports atomic, nonblocking flock acquisition. Keep
    // the inode stable across close/reopen; the kernel drops locks on exit.
    const guardDir = path.join("/tmp", "beauticode-leases-" + process.getuid!());
    await fs.mkdir(guardDir, {recursive:true, mode:0o700});
    const info = await fs.lstat(guardDir);
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) {
      throw new Error("Invalid lease directory.");
    }
    const O_EXLOCK = 0x20; // Darwin xnu/bsd/sys/fcntl.h
    const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK | O_EXLOCK;
    try {
      const handle = await fs.open(path.join(guardDir, key), flags, 0o600);
      return () => handle.close();
    } catch (error) {
      if (!["EAGAIN", "EWOULDBLOCK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const pid = await fs.readFile(file, "utf8").then(parseOwnerPid, () => null);
      throw new Error("Another " + purpose + " is running" + (pid ? " (pid " + pid + ")" : "") + ".");
    }
  }
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") return reject(error);
      // Read-only diagnostics preserve the existing PID-bearing conflict
      // contract. Never use this snapshot to decide whether to take over.
      void fs.readFile(file, "utf8").then(parseOwnerPid, () => null).then(pid => {
        const detail = pid != null && isPidAlive(pid) ? " (pid " + pid + ")" : "";
        reject(new Error("Another " + purpose + " is running" + detail + "."));
      });
    };
    server.once("error", failed);
    const ready = () => {
      server.off("error", failed);
      server.unref();
      resolve();
    };
    if (process.platform === "win32") server.listen("\\\\.\\pipe\\beauticode-lock-" + key, ready);
    else if (process.platform === "linux") server.listen("\0beauticode-lock-" + key, ready);
    else {
      // Fallback for other platforms without abstract sockets.
      const port = 20000 + Number.parseInt(key.slice(0, 8), 16) % 20000;
      server.listen({ host: "127.0.0.1", port, exclusive: true }, ready);
    }
  });
  return () => new Promise<void>(resolve => server.close(() => resolve()));
}

// Commit the verified identity to the destination name BEFORE rename. This
// also covers a crash before the first read of the displaced record. Keep
// the 36-character shape recognized by earlier retired-record scanners.
async function retirementKey(file: string, raw: string): Promise<string> {
  const s = await fs.lstat(file, { bigint: true });
  if (!s.isFile() || !s.ino) throw new Error("Unverified lock identity.");
  return crypto.createHash("sha256")
    .update([s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.size, ""].join(":"))
    .update(raw).digest("hex").slice(0, 36);
}

// Called only while holding the kernel reservation. A pre-upgrade writer
// still uses wx without the reservation and may have replaced our snapshot.
// Check the displaced inode before disposal. Never restore over another file.
async function retireObserved(file: string, observed: string, expectedKey?: string): Promise<boolean> {
  const key = await retirementKey(file, observed);
  if (expectedKey && key !== expectedKey) return false;
  if (await fs.readFile(file, "utf8") !== observed) return false;
  const moved = file + ".retired-" + key;
  try { await fs.lstat(moved); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  await fs.rename(file, moved);
  const bytes = await fs.readFile(moved, "utf8").catch(() => null);
  if (bytes !== observed || await retirementKey(moved, observed) !== key) {
    // Both restoration paths are exclusive. If neither is available the
    // retired marker must still block subsequent acquisitions.
    try {
      try { await fs.link(moved, file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        await fs.copyFile(moved, file, fs.constants.COPYFILE_EXCL);
      }
      await fs.unlink(moved);
    } catch { /* Preserve the displaced owner's record for inspection. */ }
    return false;
  }
  await fs.unlink(moved);
  return true;
}

/** A host-specific PID/command check may have finished after a newer acquisition. */
export async function removeStaleLockIfUnchanged(file: string, observed: string): Promise<boolean> {
  const resolved = path.resolve(file);
  const close = await reserve(resolved, "lock recovery").catch(() => null);
  if (!close) return false;
  try {
    return await retireObserved(resolved, observed);
  } catch {
    return false;
  } finally {
    await close();
  }
}

export async function acquireFileLock(
  filePath: string,
  opts: AcquireFileLockOptions = {},
): Promise<FileLockLease> {
  const resolved = path.resolve(filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  const close = await reserve(resolved, opts.purpose ?? "operation");
  try {
    const prefix = path.basename(resolved) + ".retired-";
    for (const name of await fs.readdir(path.dirname(resolved))) {
      if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}$/i.test(name.slice(prefix.length))) continue;
      const retired = path.join(path.dirname(resolved), name);
      const info = await fs.lstat(retired);
      if (!info.isFile()) throw new Error("Unverified retired lock.");
      const key = name.slice(prefix.length);
      if (info.size > 64 * 1024 && !/^[a-f0-9]{36}$/.test(key)) throw new Error("Unverified retired lock.");
      const raw = await fs.readFile(retired, "utf8");
      // Only retireObserved issues a key after a stale decision. Host probes
      // may already have ruled out ownership despite a reused, live PID.
      if (key === await retirementKey(retired, raw)) {
        await fs.unlink(retired);
        continue;
      }
      const pid = parseOwnerPid(raw);
      if (!pid || isPidAlive(pid) || info.size > 64 * 1024) {
        throw new Error("Another operation may be running (retired lock).");
      }
    }
    const lease = await openLease(resolved, opts);
    let releasing: Promise<void> | undefined;
    return {
      owner: lease.owner,
      release() { return releasing ??= lease.release().finally(close); },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function openLease(resolved: string, opts: AcquireFileLockOptions): Promise<FileLockLease> {
  const staleMs = Math.max(1_000, opts.staleMs ?? 120_000);
  let waitedForExit = false;
  const owner: FileLockOwner = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
  };

  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const handle = await fs.open(resolved, "wx", 0o600);
      try {
        const record = { ...opts.metadata, ...owner };
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
        await handle.sync();
      } catch (error) {
        const original = await handle.stat({bigint:true}).catch(() => null);
        await handle.close().catch(() => {});
        const current = await fs.lstat(resolved, {bigint:true}).catch(() => null);
        if (original?.ino && current?.ino === original.ino && current.dev === original.dev) {
          await fs.rm(resolved, { force: true }).catch(() => {});
        }
        throw error;
      }

      let released = false;
      return {
        owner,
        async release(): Promise<void> {
          if (released) return;
          released = true;
          try {
            const raw = await fs.readFile(resolved, "utf8");
            const current = parseOwner(raw);
            if (current?.nonce !== owner.nonce) return;
          } catch {
            return;
          } finally {
            await handle.close().catch(() => {});
          }
          try {
            const raw = await fs.readFile(resolved, "utf8");
            if (parseOwner(raw)?.nonce === owner.nonce) {
              await fs.rm(resolved, { force: true });
            }
          } catch {
            /* already released/taken over */
          }
        },
      };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code !== "EEXIST") throw error;
    }

    let raw: string;
    let key: string;
    let age = 0;
    try {
      raw = opts.recoverExitedOwner
        ? await readRestartRecord(resolved)
        : await fs.readFile(resolved, "utf8");
      key = await retirementKey(resolved, raw);
      age = Date.now() - (await fs.stat(resolved)).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const existing = parseOwner(raw);
    const existingPid = parseOwnerPid(raw);
    if (existingPid != null && isPidAlive(existingPid)) {
      throw new Error(
        `Another ${opts.purpose ?? "operation"} is running (pid ${existingPid}).`,
      );
    }
    let grace = staleMs;
    if (existing && opts.recoverExitedOwner?.(existing)) {
      // PID probing has already rejected live or unverifiable owners. Preserve
      // the first second of startup. Never carry this decision across retries.
      const ageMs = Math.min(age, Date.now() - Date.parse(existing.startedAt));
      if (ageMs >= 0 && ageMs <= 1_000 && !waitedForExit) {
        waitedForExit = true;
        await new Promise(resolve => setTimeout(resolve, 1_005 - ageMs));
        continue;
      }
      if (ageMs > 1_000) grace = 1_000;
    }
    if (isFreshOwner(existing, age, grace)) {
      throw new Error(
        `Another ${opts.purpose ?? "operation"} may be starting; lock owner is not readable yet.`,
      );
    }

    if (!await retireObserved(resolved, raw, key)) {
      throw new Error("Another " + (opts.purpose ?? "operation") + " is running.");
    }
  }
  throw new Error(`Could not acquire ${opts.purpose ?? "file"} lock.`);
}
