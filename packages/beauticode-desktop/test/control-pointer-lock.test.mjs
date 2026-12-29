import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withPointerLock } from "../src/control-pointer-lock.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-pointer-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, lock: path.join(root, ".control-center-package.lock") };
}

test("a new claim between unlink and rmdir survives a successful handoff", t => {
  const { root, lock } = fixture(t);
  const next = path.join(lock, process.pid + "-cafecafe1234abcd");
  const remove = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", function (dir, ...rest) {
    if (dir === lock) fs.writeFileSync(next, "", { flag: "wx" });
    return remove(dir, ...rest);
  }, { times: 1 });
  assert.equal(withPointerLock(root, () => "published"), "published");
  assert.deepEqual(fs.readdirSync(lock), [path.basename(next)]);
});

test("losing the empty lock directory cannot replace an action error", t => {
  const { root, lock } = fixture(t);
  const failure = new Error("publish failed");
  assert.throws(() => withPointerLock(root, () => {
    fs.writeFileSync(path.join(lock, "retain"), "note");
    throw failure;
  }), error => error === failure);
  assert.equal(fs.readFileSync(path.join(lock, "retain"), "utf8"), "note");
});

function oldClaim(t) {
  t.mock.method(Atomics, "wait", () => "timed-out");
  const { root, lock } = fixture(t);
  fs.mkdirSync(lock);
  const claim = path.join(lock, process.pid + "-132455667788aaee");
  fs.writeFileSync(claim, "");
  const lstat = fs.lstatSync;
  const old = Date.now() - 300_000;
  t.mock.method(fs, "lstatSync", (file, options) => {
    const stat = lstat(file, options);
    if (file === claim && stat) stat.birthtimeMs = stat.mtimeMs = old;
    return stat;
  });
  return { root, lock, claim };
}

function started(secondsAgo) {
  if (process.platform === "win32") return new Date(Date.now() - secondsAgo * 1000).toISOString();
  return String(Math.floor(secondsAgo / 60)).padStart(2, "0") + ":00";
}

test("a live PID born after a stale claim does not own it", t => {
  const { root, lock } = oldClaim(t);
  const probe = t.mock.method(childProcess, "execFileSync", () => started(60));
  assert.equal(withPointerLock(root, () => "recovered"), "recovered");
  assert.equal(probe.mock.callCount(), 1);
  assert.ok(!fs.existsSync(lock));
});

test("contention on a fresh claim never starts a process helper", t => {
  const { root, lock } = fixture(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, process.pid + "-132455667788aaee"), "");
  t.mock.method(Atomics, "wait", () => "timed-out");
  const probe = t.mock.method(childProcess, "execFileSync", () => "unexpected");
  assert.throws(() => withPointerLock(root, () => assert.fail("live lock taken")), /busy/);
  assert.equal(probe.mock.callCount(), 0);
});

test("an old claim stays locked when its holder predates it or cannot be verified", t => {
  const { root, claim } = oldClaim(t);
  for (const result of [started(600), "unknown", null]) {
    const probe = t.mock.method(childProcess, "execFileSync", () => {
      if (!result) throw new Error("unavailable");
      return result;
    });
    assert.throws(() => withPointerLock(root, () => assert.fail("live lock taken")), /busy/);
    assert.equal(probe.mock.callCount(), 1);
    probe.mock.restore();
    assert.ok(fs.existsSync(claim));
  }
});
