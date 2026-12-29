import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as cli from "../../../integrations/codex-desktop/cli.js";

test("a successful launcher exit is insufficient without a stable live guardian for this version", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-launch-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const hostRoot = path.join(root, "codex-plugin");
  const activeRoot = path.join(hostRoot, "versions", "v-123-test");
  const runtime = { hostRoot, activeRoot };
  const lock = path.join(root, "hosts", "codex", "guardian.lock");
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const write = nonce => fs.writeFile(lock, JSON.stringify({ pid: process.pid, nonce }));
  const first = "a".repeat(24), second = "b".repeat(24);
  const command = '"C:\\Program Files\\nodejs\\node.exe" "' + path.join(activeRoot, "codex-watchdog.mjs") + '"';
  const check = (commandLine, pause = async () => {}) =>
    cli.waitForWindowsGuardian(runtime, { commandLine, pause, attempts: 2 });
  await assert.rejects(check(() => command), /guardian/);
  await write(first);
  await assert.rejects(check(() => ""), /guardian/);
  await assert.rejects(check(() => command.replace("v-123-test", "older")), /guardian/);
  await assert.rejects(check(() => command + " --quick-launch"), /guardian/);
  await assert.rejects(check(() => command.replace("node.exe", "editor.exe")), /guardian/);
  await assert.rejects(check(() => command, () => write(second)), /guardian/);
  await assert.rejects(check(() => command, () => fs.unlink(lock)), /guardian/);
  await write(first);
  assert.equal(await check(() => command), process.pid);
});
