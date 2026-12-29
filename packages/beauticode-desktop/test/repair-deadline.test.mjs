import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeRepairAction } from "../src/control-actions.mjs";
import { runHostCommand } from "../src/index.mjs";

test("aggregate repair waits for the CLI to reap its timed-out installer", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-repair-writer-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await fs.mkdir(path.join(root, "codex"));
  await fs.writeFile(path.join(root, "package.json"), '{"type":"commonjs"}');
  await fs.writeFile(path.join(root, "codex", "cli.js"), `
    const fs = require("node:fs");
    fs.writeFileSync("started", String(process.pid));
    setTimeout(() => fs.writeFileSync("late", "still running"), 2500);
  `);
  // The injected CLI executes only the temporary installer, never real setup.
  const cli = path.join(root, "aggregate.mjs");
  await fs.writeFile(cli, `
    import { runHostCommand } from ${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)};
    import { spawnSync } from "node:child_process";
    import fs from "node:fs";
    try { runHostCommand("codex", "install", { runtimeRoot: process.cwd(), spawnSync }); }
    finally { fs.writeFileSync("reaped", "done"); }
  `);
  const task = executeRepairAction({ action: "install-all" }, {
    installTimeoutMs: 1500,
    spawnFn: (node, _args, opts) => spawn(node, [cli], { ...opts, cwd: root }),
    diagnose: async () => ({ hosts: [] }),
  });
  const outcome = await task.then(() => null, error => error);
  assert.equal(await fs.readFile(path.join(root, "reaped"), "utf8"), "done");
  const pid = Number(await fs.readFile(path.join(root, "started"), "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  await assert.rejects(fs.stat(path.join(root, "late")), { code: "ENOENT" });
  assert.match(outcome?.message || "", /超时/);
});

test("expired aggregate deadlines prevent dispatch to the next host", () => {
  let started = false;
  assert.throws(() => runHostCommand("codex", "install", {
    env: { BEAUTICODE_REPAIR_DEADLINE_MS: String(Date.now() - 100) },
    spawnSync: () => { started = true; return { status: 0 }; },
  }), /超时/);
  assert.equal(started, false);
});

test("a single-host timeout does not release the repair until close", async () => {
  const child = new EventEmitter();
  let stopped = false;
  child.kill = () => {
    setImmediate(() => { stopped = true; child.emit("close", null); });
    return true;
  };
  const task = executeRepairAction({ action: "install-host", host: "codex" }, {
    installTimeoutMs: 10, spawnFn: () => child, diagnose: async () => ({ hosts: [] }),
  });
  const fallback = setTimeout(() => child.emit("close", 0), 500);
  try {
    await assert.rejects(task, /超时/);
    assert.equal(stopped, true);
  } finally { clearTimeout(fallback); }
});
