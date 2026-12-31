import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stageDesktopAggregate } from "../../../scripts/pack-desktop-aggregate.mjs";

test("staged Codex guardian entry acquires its lease and relaunches only its fixture helper", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-guardian-entry-"));
  const local = path.join(dir, "local");
  const home = path.join(local, "beautiCode", "hosts", "codex");
  const marker = path.join(dir, "boots.txt");
  let guardian;
  let closed;
  try {
    await stageDesktopAggregate(path.join(dir, "stage"), { build: false });
    const codex = path.join(dir, "stage", "runtime", "codex");
    // Only the worker is substituted. The actual npm entry runs without
    // touching a real desktop client, user data or login configuration.
    await fs.writeFile(path.join(codex, "watch-host.mjs"), [
      'import { appendFileSync } from "node:fs";',
      'appendFileSync(process.env.BC_TEST_MARKER, process.ppid + ":" + process.pid + "\\n");',
      'process.exit(7);',
    ].join("\n"));
    guardian = spawn(process.execPath, [path.join(codex, "codex-watchdog.mjs")], {
      env: { ...process.env, LOCALAPPDATA: local, HOME: dir, USERPROFILE: dir, BC_TEST_MARKER: marker },
      windowsHide: true, stdio: "ignore",
    });
    closed = once(guardian, "close");
    const deadline = Date.now() + 12_000;
    let boots = [];
    while (Date.now() < deadline && guardian.exitCode === null) {
      const contents = await fs.readFile(marker, "utf8").catch(() => "");
      boots = contents.trim().split("\n").filter(Boolean);
      if (boots.length >= 2) break;
      await delay(75);
    }
    assert.equal(guardian.exitCode, null, "the packaged guardian died during startup");
    assert.ok(boots.length >= 2);
    assert.ok(boots.every(row => Number(row.split(":")[0]) === guardian.pid));
    assert.notEqual(boots[0], boots[1]);
    const lock = JSON.parse(await fs.readFile(path.join(home, "guardian.lock"), "utf8"));
    assert.equal(lock.pid, guardian.pid);
    assert.match(await fs.readFile(path.join(home, "logs", "codex-guardian.log"), "utf8"), /helper stopped reason=7/);
  } finally {
    if (guardian && guardian.exitCode === null) guardian.kill();
    if (closed) await closed;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
