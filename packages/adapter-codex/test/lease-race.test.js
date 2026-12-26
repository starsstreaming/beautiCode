import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireFileLock } from "../../core/dist/file-lock.js";
import { recoverStaleCodexGuardianLock, recoverStaleCodexLock } from "../../../integrations/codex-desktop/lifecycle.mjs";

for (const [name, recover] of [
  ["guardian", recoverStaleCodexGuardianLock],
  ["injector", recoverStaleCodexLock],
]) {
  test(name + ": a delayed stale read cannot even temporarily displace a new lease", { timeout: 15000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-reclaim-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, "hosts", "codex", name + ".lock");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ pid: 999999, startedAt: "2000-01-01T00:00:00.000Z", nonce: "stale" }));
    const read = fs.readFile.bind(fs), rename = fs.rename.bind(fs);
    const observed = Promise.withResolvers(), resume = Promise.withResolvers();
    let pause = true, held = false, moved = false;
    t.mock.method(fs, "readFile", async (src, ...rest) => {
      const bytes = await read(src, ...rest);
      if (src === file && pause) {
        pause = false;
        observed.resolve();
        await resume.promise;
      }
      return bytes;
    });
    t.mock.method(fs, "rename", async (src, ...rest) => {
      if (held && src === file) moved = true;
      return rename(src, ...rest);
    });
    const options = { pidAlive: () => false };
    const delayed = recover(file, root, options);
    await observed.promise;
    assert.equal(await recover(file, root, options), true);
    const first = await acquireFileLock(file);
    try {
      held = true;
      resume.resolve();
      assert.equal(await delayed, false);
      assert.equal(moved, false);
      assert.equal(JSON.parse(await read(file, "utf8")).nonce, first.owner.nonce);
      await assert.rejects(acquireFileLock(file), /running/);
    } finally { await first.release(); }
  });
}
