import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureWorkBuddyCdp } from "../dist/index.js";

test("seeing the WorkBuddy-app main process does not make it a restartable launcher", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-role-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const main = path.join(root, "WorkBuddy-app.exe");
  await fs.writeFile(main, "inert fixture; never executed");
  let stopped = 0;
  let launched = 0;
  const proc = { pid: 77, name: "WorkBuddy-app.exe", executablePath: main,
    commandLine: `"${main}"`, port: null, createdAtMs: 1000 };
  const options = { deps: { discover: async () => null, listProcesses: async () => [proc],
    findExecutable: () => null, now: () => 1001, pickPort: async () => 9335,
    stopFreshProcess: async () => { stopped++; return true; },
    launchWithCdp: async () => { launched++; }, waitForCdp: async () => null } };
  await assert.rejects(() => ensureWorkBuddyCdp(options), { code: "executable-not-found" });
  const other = path.join(root, "Different.exe");
  await fs.writeFile(other, "not a WorkBuddy launcher");
  proc.commandLine = '"' + other + '" --test';
  await assert.rejects(() => ensureWorkBuddyCdp(options), {code: "executable-not-found"});
  assert.equal(stopped, 0);
  assert.equal(launched, 0);
});
