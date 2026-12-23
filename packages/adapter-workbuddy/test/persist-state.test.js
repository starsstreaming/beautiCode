import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import vm from 'node:vm';

test('watcher accepts exactly 256 KiB and preserves the previous file on rejection or failed promotion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-wb-persist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  // Loading the runner as a module would start a real client connection.
  const source = fs.readFileSync(new URL('../../../scripts/wb-cdp-runner.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function writePersistState('), source.indexOf('function startWatcher('));
  const io = { ...fs };
  const save = vm.runInNewContext('(' + code + ')', { fs: io, crypto, Buffer });
  const empty = JSON.stringify({ wallpaper: '图' });
  const exact = empty.replace('图', '图' + 'x'.repeat(262144 - Buffer.byteLength(empty)));
  save(file, exact);
  for (const bad of [exact.replace('图', '图x'), '{}x', JSON.stringify({themes: Array(201).fill({})})]) {
    assert.throws(() => save(file, bad));
  }
  io.renameSync = () => { throw new Error('busy'); };
  assert.throws(() => save(file, '{}'), /busy/);
  assert.equal(fs.readFileSync(file, 'utf8'), exact);
  assert.deepEqual(fs.readdirSync(root), ['state.json']);
});
