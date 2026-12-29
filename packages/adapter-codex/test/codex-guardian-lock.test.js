import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acquireUpgradeLock,
  inspectCodexGuardianLock,
  recoverStaleCodexGuardianLock,
} from "../../../integrations/codex-desktop/lifecycle.mjs";

test("A01: guardian lock inspection handles live lock, fresh partial, stale partial, PID reuse and uncertain probe", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-locks-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "codex-plugin");
  const lockPath = path.join(root, "hosts", "codex", "guardian.lock");
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let now = Date.now() + 60_000;

  // Fresh partial lock must not be deleted.
  await fs.writeFile(lockPath, '{"pid":', "utf8");
  const stat = await fs.stat(lockPath);
  const freshPartial = await inspectCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 1_000 });
  assert.equal(freshPartial.status, "fresh-partial");
  assert.equal(await recoverStaleCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 1_000 }), false);
  assert.equal(await fs.readFile(lockPath, "utf8"), '{"pid":');

  // Stale partial lock (>10s) is reclaimable.
  const stalePartial = await inspectCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 15_000 });
  assert.equal(stalePartial.status, "stale");
  assert.equal(await recoverStaleCodexGuardianLock(lockPath, [home], { now: () => stat.mtimeMs + 15_000 }), true);
  await assert.rejects(() => fs.access(lockPath));

  // PID reused after lock startedAt (even if command matches) is detected via creation time.
  const startedAt = new Date(now - 20_000).toISOString();
  await fs.writeFile(lockPath, JSON.stringify({ pid: 4001, nonce: "01234567-89ab-cdef-0123-456789abcdef", startedAt }), "utf8");
  const reusedByTime = await inspectCodexGuardianLock(lockPath, [home], {
    now: () => now,
    pidAlive: () => true,
    inspectProcess: () => ({
      found: true,
      pid: 4001,
      commandLine: `node "${path.join(home, "codex-watchdog.mjs")}"`,
      createdAtMs: now - 5_000,
    }),
  });
  assert.equal(reusedByTime.status, "stale");
  assert.equal(reusedByTime.reason, "pid-reused-created-after-lock");

  // Uncertain probe failure fails closed.
  const uncertain = await inspectCodexGuardianLock(lockPath, [home], {
    now: () => now,
    pidAlive: () => true,
    inspectProcess: () => { throw new Error("access denied"); },
  });
  assert.equal(uncertain.status, "uncertain");
  assert.equal(await recoverStaleCodexGuardianLock(lockPath, [home], {
    now: () => now,
    pidAlive: () => true,
    inspectProcess: () => { throw new Error("access denied"); },
  }), false);
});

test("A01 audit fixes: upgrade.lock never double-acquires or displaces live lease under multi-way stale-lock contention", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a01-upglock-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lockPath = path.join(root, "hosts", "codex", "upgrade.lock");
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  await fs.writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: "stale-nonce", startedAt: "2020-01-01T00:00:00.000Z" }),
    "utf8",
  );
  const oldTime = new Date(Date.now() - 120_000);
  await fs.utimes(lockPath, oldTime, oldTime);

  // 10 concurrent contenders racing to reclaim the same stale upgrade.lock:
  // strictly at most ONE acquires the lease, and the winning lease stays intact on disk.
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      acquireUpgradeLock(lockPath, {
        now: () => Date.now(),
        pidAlive: (pid) => pid !== 999999,
        staleMs: 30_000,
      }),
    ),
  );
  const winners = results.filter(Boolean);
  assert.equal(winners.length, 1, `expected exactly 1 upgrade lock winner, got ${winners.length}`);
  const onDisk = JSON.parse(await fs.readFile(lockPath, "utf8"));
  assert.equal(onDisk.nonce, winners[0].nonce, "winning live lease must remain untouched on disk");

  // While winner holds the lock, another contender cannot acquire or move it.
  const whileHeld = await acquireUpgradeLock(lockPath, {
    now: () => Date.now(),
    pidAlive: () => true,
    staleMs: 30_000,
  });
  assert.equal(whileHeld, null);
  await winners[0].release();
  assert.equal(fsSync.existsSync(lockPath), false, "release removes owned lock cleanly");
});
