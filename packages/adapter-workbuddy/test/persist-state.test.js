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
  const source = fs.readFileSync(new URL('../../../scripts/wb-presentation.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function parsePersistState('), source.indexOf('function startWatcher('));
  const io = { ...fs };
  const save = vm.runInNewContext(code + '\nwritePersistState', { fs: io, crypto, Buffer });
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

test('a watcher cannot replace a legacy or damaged state with a smaller live sample', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-wb-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const source = fs.readFileSync(new URL('../../../scripts/wb-presentation.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function parsePersistState('), source.indexOf('function startWatcher('));
  const save = vm.runInNewContext(code + '\nwritePersistState', { fs, crypto, Buffer });
  const themes = Array.from({ length: 201 }, (_, i) => ({ id: 'id-' + i, name: '主题', path: i + '.png', type: 'image' }));
  const next = JSON.stringify({ themes: themes.slice(0, 200), activeThemeId: null });
  for (const raw of [
    JSON.stringify({ themes, activeThemeId: 'id-200' }),
    JSON.stringify({ themes: [themes[0], { ...themes[1], path: null }] }),
    JSON.stringify({ themes: [themes[0], { ...themes[1], type: 'unknown' }] }),
    JSON.stringify({ themes: [], extra: '字'.repeat(90000) }),
    '{"themes":', JSON.stringify({ themes: {} }),
  ]) {
    fs.writeFileSync(file, raw);
    try { save(file, next); } catch { /* the runner reports failed writes */ }
    assert.equal(fs.readFileSync(file, 'utf8') === raw, true, 'the original must remain byte-identical');
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
  }
  fs.writeFileSync(file, next);
  save(file, JSON.stringify({ ...JSON.parse(next), activeThemeId: 'id-199' }));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).activeThemeId, 'id-199');
});
