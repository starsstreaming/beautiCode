import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectCodexGuardianLock } from "../../../integrations/codex-desktop/guardian-lock.mjs";

test("a matching command without a process generation does not prove the expected guardian", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-identity-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "codex-plugin");
  const expectedGuardian = path.join(home, "versions", "v-current", "codex-watchdog.mjs");
  const file = path.join(dir, "hosts", "codex", "guardian.lock");
  const now = Date.now();
  const raw = JSON.stringify({ pid: 612, nonce: "cd".repeat(16), startedAt: new Date(now).toISOString() });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, raw);
  const probe = createdAtMs => inspectCodexGuardianLock(file, [home], {
    platform: "win32", expectedGuardian, pidAlive: () => true,
    inspectProcess: () => ({ commandLine: 'node "' + expectedGuardian + '"', createdAtMs }),
  });
  assert.equal((await probe(null)).status, "uncertain");
  assert.equal((await probe(now - 400)).status, "owned");
  assert.equal(await fs.readFile(file, "utf8"), raw);
});
