import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

for (const mode of ['held', 'free', 'close-during-start', 'stop-failure']) {
  test('Codex startup repair only runs after exclusive session ownership · ' + mode, async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'watch-owner-'));
    t.after(() => fs.rm(tmp, { force: true, recursive: true }));
    const watcher = path.join(tmp, 'watch-host.mjs');
    await fs.copyFile(new URL('../../../integrations/codex-desktop/watch-host.mjs', import.meta.url), watcher);
    const vendor = path.join(tmp, 'vendor', 'adapter-codex');
    await fs.mkdir(vendor, { recursive: true });
    await fs.writeFile(path.join(tmp, 'package.json'), '{"type":"module"}');
    await fs.writeFile(path.join(vendor, 'index.js'), [
      'export function startCodexStartupRepairMonitor() {',
      '  console.log("observe"); return { close() { console.log("close"); } };',
      '}',
      'export class BeautiSession {',
      '  async start() {',
      '    console.log("start");',
      '    if (process.env.BC_TEST_LOCK === "held") throw new Error("another injector is running");',
      '    if (process.env.BC_TEST_LOCK === "close-during-start") process.emit("SIGTERM");',
      '    await new Promise(resolve => setTimeout(resolve, 10));',
      '    console.log("acquired");',
      '    setImmediate(() => process.emit("SIGTERM"));',
      '  }',
      '  async stop() { console.log("stop"); if (process.env.BC_TEST_LOCK === "stop-failure") throw new Error("stop rejected"); }',
      '}',
    ].join('\n'));
    const r = spawnSync(process.execPath, [watcher], {
      env: { ...process.env, BC_TEST_LOCK: mode },
      cwd: tmp, encoding: 'utf8', windowsHide: true, timeout: 8000,
    });
    assert.equal(r.status, mode === 'stop-failure' ? 1 : 0, r.stderr);
    assert.doesNotMatch(r.stderr, /unhandled|stop rejected/i);
    assert.deepEqual(r.stdout.trim().split(/\r?\n/),
      mode === 'held' ? ['start'] : mode === 'close-during-start' ? ['start', 'acquired', 'stop']
        : ['start', 'acquired', 'observe', 'close', 'stop']);
  });
}
