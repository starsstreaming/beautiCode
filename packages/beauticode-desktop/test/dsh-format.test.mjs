import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const moduleUrl = process.env.BEAUTICODE_TEST_DESKTOP_DIR
  ? pathToFileURL(path.join(process.env.BEAUTICODE_TEST_DESKTOP_DIR, 'src', 'dsh-installation.mjs'))
  : new URL('../src/dsh-installation.mjs', import.meta.url);
const { inspectDshInstallation } = await import(moduleUrl);

test('DSH settings reformatting keeps the active bridge detectable', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-dsh-status-'));
  const entry = path.join(root, 'index.mjs');
  const patch = path.join(root, 'cordis.patch.yml');
  const manifest = path.join(root, 'package.json');
  const opts = { home: root, env: { DSH_HOME: root } };
  await fs.writeFile(entry, '');
  await fs.writeFile(manifest, JSON.stringify({ name: 'beauticode-dsh', version: '1.0.34' }));
  t.after(async () => {
    for (const file of [entry, patch, manifest]) await fs.unlink(file);
    await fs.rmdir(root);
  });
  for (const [inject, expected] of [
    ['[webServer]', true], ['[ webServer ]', true], ['[  webServer  ]', true],
    ['[webServer, other]', false], ['[other]', false], ['[web Server]', false],
    ['[ webServer ]\n      disabled: true', false],
  ]) {
    const text = [
      '# beauticode-bridge (installer)',
      '- insert:',
      '    - id: beauticode-bridge',
      '      name: ' + pathToFileURL(entry).href,
      '      inject: ' + inject,
      '- id: ui-settings-general',
      '  config: {}',
      '',
    ].join('\n');
    await fs.writeFile(patch, text);
    assert.equal(inspectDshInstallation(opts).installed, expected, inject);
  }
});
