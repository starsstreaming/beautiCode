import assert from "node:assert/strict";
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
