import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireFileLock, removeStaleLockIfUnchanged } from "../dist/file-lock.js";

const NONCE = "01234567-89ab-cdef-0123-456789abcdef";

function existingOwner(pid, startedAt = new Date().toISOString()) {
  return `${JSON.stringify({
    pid,
    nonce: NONCE,
    startedAt,
  })}\n`;
}

async function writeStaleOwner(file, raw) {
  await fs.writeFile(file, raw, "utf8");
  const old = new Date(Date.now() - 5_000);
  await fs.utimes(file, old, old);
}

for (const boundary of ["unlink", "rename"]) {
  test("verified malformed retirement survives interruption at " + boundary, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-retry-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, "store.lock");
    await writeStaleOwner(file, "{");
    const original = fs[boundary].bind(fs);
    const mock = t.mock.method(fs, boundary, async (...args) => {
      if (boundary === "rename") await original(...args);
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    await assert.rejects(acquireFileLock(file, { staleMs: 1000 }), /busy/);
    mock.mock.restore();
    const lease = await acquireFileLock(file);
    await assert.rejects(acquireFileLock(file), /running/);
    await lease.release();
    assert.deepEqual(await fs.readdir(root), []);
  });
}

for (const [label, raw] of [["reused PID", existingOwner(process.pid)], ["large record", "x".repeat(65537)]]) {
  test("host-confirmed stale retirement survives failed unlink: " + label, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-confirmed-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, "store.lock");
    await writeStaleOwner(file, raw);
    const mock = t.mock.method(fs, "unlink", async () => { throw new Error("busy"); });
    assert.equal(await removeStaleLockIfUnchanged(file, raw), false);
    mock.mock.restore();
    const lease = await acquireFileLock(file);
    await lease.release();
    assert.deepEqual(await fs.readdir(root), []);
  });
}

test("never discard a modified retirement, even with the original key", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-retired-edit-"));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const file = path.join(root, "store.lock");
  await writeStaleOwner(file, "{");
  const mock = t.mock.method(fs, "unlink", async () => { throw new Error("busy"); });
  await assert.rejects(acquireFileLock(file,{staleMs:1000}), /busy/);
  mock.mock.restore();
  const marker = path.join(root,(await fs.readdir(root))[0]);
  await fs.writeFile(marker,existingOwner(process.pid));
  await assert.rejects(acquireFileLock(file), /retired/);
  await fs.access(marker);
});

test("unknown or live retired records block even after aging", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-unverified-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "store.lock");
  const marker = file + ".retired-" + NONCE;
  for (const raw of ["{", JSON.stringify({pid:process.pid})]) {
    await writeStaleOwner(marker, raw);
    await assert.rejects(acquireFileLock(file, { staleMs: 1000 }), /retired/);
    assert.equal(await fs.readFile(marker, "utf8"), raw);
  }
});

test("does not reclaim a lock when PID probing is denied with EPERM", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-file-lock-eperm-"));
  const file = path.join(root, "lock.json");
  const raw = existingOwner(process.pid, new Date(Date.now() - 5_000).toISOString());
  const originalKill = process.kill;
  t.after(async () => {
    process.kill = originalKill;
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeStaleOwner(file, raw);

  process.kill = ((pid, signal) => {
    if (pid === process.pid && signal === 0) {
      const error = new Error("operation not permitted");
      error.code = "EPERM";
      throw error;
    }
    return originalKill.call(process, pid, signal);
  });

  await assert.rejects(
    () => acquireFileLock(file, { purpose: "test", staleMs: 1_000 }),
    /Another test is running \(pid \d+\)\./,
  );
  assert.equal(await fs.readFile(file, "utf8"), raw);
});

test("reclaims a stale lock only when PID probing reports ESRCH", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-file-lock-esrch-"));
  const file = path.join(root, "lock.json");
  const deadPid = 4_242_424;
  const raw = existingOwner(deadPid, new Date(Date.now() - 5_000).toISOString());
  const originalKill = process.kill;
  t.after(async () => {
    process.kill = originalKill;
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeStaleOwner(file, raw);

  process.kill = ((pid, signal) => {
    if (pid === deadPid && signal === 0) {
      const error = new Error("no such process");
      error.code = "ESRCH";
      throw error;
    }
    return originalKill.call(process, pid, signal);
  });

  const lease = await acquireFileLock(file, {
    purpose: "test",
    staleMs: 1_000,
  });
  try {
    assert.equal(lease.owner.pid, process.pid);
    assert.notEqual(lease.owner.nonce, NONCE);
  } finally {
    await lease.release();
  }
  await assert.rejects(() => fs.access(file), { code: "ENOENT" });
});

test("keeps a freshly written dead-PID lock during the startup grace period", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-file-lock-fresh-"));
  const file = path.join(root, "lock.json");
  const deadPid = 4_242_426;
  const raw = existingOwner(deadPid);
  const originalKill = process.kill;
  t.after(async () => {
    process.kill = originalKill;
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeStaleOwner(file, raw);
  // Keep the record timestamp fresh while making its mtime old. This checks
  // that the owner timestamp is part of the conservative stale decision.
  await fs.utimes(file, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));

  process.kill = ((pid, signal) => {
    if (pid === deadPid && signal === 0) {
      const error = new Error("no such process");
      error.code = "ESRCH";
      throw error;
    }
    return originalKill.call(process, pid, signal);
  });

  await assert.rejects(
    () => acquireFileLock(file, { purpose: "test", staleMs: 1_000 }),
    /Another test may be starting; lock owner is not readable yet\./,
  );
  assert.equal(await fs.readFile(file, "utf8"), raw);
});

test("does not reclaim a lock when PID probing returns an unknown error", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-file-lock-unknown-"));
  const file = path.join(root, "lock.json");
  const deadPid = 4_242_425;
  const raw = existingOwner(deadPid, new Date(Date.now() - 5_000).toISOString());
  const originalKill = process.kill;
  t.after(async () => {
    process.kill = originalKill;
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeStaleOwner(file, raw);

  process.kill = ((pid, signal) => {
    if (pid === deadPid && signal === 0) {
      throw new Error("permission status unavailable");
    }
    return originalKill.call(process, pid, signal);
  });

  await assert.rejects(
    () => acquireFileLock(file, { purpose: "test", staleMs: 1_000 }),
    /Another test is running \(pid 4242425\)\./,
  );
  assert.equal(await fs.readFile(file, "utf8"), raw);
});

for (const name of ["store.lock", ".manager.lock"]) {
  test(name + " refuses a second writer during stale recovery and while a held record is missing", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-contenders-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, name);
    await writeStaleOwner(file, "incomplete");
    const leases = await Promise.allSettled(Array.from({ length: 8 }, () => acquireFileLock(file, { staleMs: 1000 })));
    const owners = leases.filter(r => r.status === "fulfilled").map(r => r.value);
    try {
      assert.equal(owners.length, 1);
      assert.equal(JSON.parse(await fs.readFile(file, "utf8")).nonce, owners[0].owner.nonce);
      await assert.rejects(acquireFileLock(file, {purpose: "beautiCode store mutation"}),
        {message: "Another beautiCode store mutation is running (pid " + process.pid + ")."});
      await fs.unlink(file);
      await assert.rejects(acquireFileLock(file), /running/);
      await fs.writeFile(file, "external replacement");
    } finally {
      await Promise.all(owners.map(lease => lease.release()));
    }
    assert.equal(await fs.readFile(file, "utf8"), "external replacement");
  });
}

test("the kernel guard spans processes and is released on abrupt owner exit", { timeout: 20000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-lease-ipc-"));
  const file = path.join(dir, "store.lock");
  const url = new URL("../dist/file-lock.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", [
    "import {acquireFileLock} from " + JSON.stringify(url) + ";",
    "const lease = await acquireFileLock(process.argv[1]);",
    "process.on('message', () => process.exit(0));",
    "process.send(lease.owner);",
  ].join("\n"), file], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const exit = once(child, "exit");
  const [owner] = await once(child, "message");
  await fs.unlink(file);
  let duplicate;
  try {
    await assert.rejects(async () => { duplicate = await acquireFileLock(file); }, /running/);
  } finally {
    await duplicate?.release();
    child.send("exit");
    await exit;
  }
  await writeStaleOwner(file, existingOwner(owner.pid, "2000-01-01T00:00:00Z"));
  const next = await acquireFileLock(file, { staleMs: 1000 });
  await next.release();
});

test("an older writer swapping the stale file at the retirement boundary keeps its lease", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-legacy-race-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const file = path.join(root, "store.lock");
  await writeStaleOwner(file, "stale");
  const active = existingOwner(process.pid);
  const move = fs.rename.bind(fs);
  let swapped = false;
  t.mock.method(fs, "rename", async (from, to) => {
    if (from === file && !swapped) {
      swapped = true;
      await fs.unlink(file);
      await fs.writeFile(file, active, {flag: "wx"});
    }
    return move(from, to);
  });
  await assert.rejects(acquireFileLock(file, {staleMs: 1000}), /running/);
  assert.equal(swapped, true);
  assert.equal(await fs.readFile(file, "utf8"), active);
});

for (const copyFails of [false, true]) {
  test("an unsupported hard link never loses a live legacy owner (copy fails: " + copyFails + ")", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-retired-"));
    t.after(() => fs.rm(root, {recursive:true,force:true}));
    const file = path.join(root, "store.lock");
    await writeStaleOwner(file, "stale");
    const active = existingOwner(process.pid);
    const move = fs.rename.bind(fs);
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === file) {
        await fs.unlink(file);
        await fs.writeFile(file, active, {flag: "wx"});
      }
      return move(from, to);
    });
    t.mock.method(fs, "link", async () => { throw Object.assign(new Error("unsupported"), {code:"ENOTSUP"}); });
    if (copyFails) t.mock.method(fs, "copyFile", async () => { throw Object.assign(new Error("busy"), {code:"EBUSY"}); });
    await assert.rejects(acquireFileLock(file, {staleMs:1000}), /running/);
    if (!copyFails) assert.equal(await fs.readFile(file, "utf8"), active);
    await assert.rejects(acquireFileLock(file, {staleMs:1000}), /running|retired/);
    assert.equal((await fs.readdir(root)).length, 1);
  });
}

test("macOS lock acquisition does not depend on a TCP listener", {skip:process.platform !== "darwin"}, async t => {
  const {default: net} = await import("node:net");
  t.mock.method(net, "createServer", () => assert.fail("unexpected TCP listener"));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-mac-lease-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const file = path.join(root, "store.lock");
  const first = await acquireFileLock(file);
  try { await assert.rejects(acquireFileLock(file), /running/); }
  finally { await first.release(); }
});
