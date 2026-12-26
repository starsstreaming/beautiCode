import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';

test('invalid desktop manifest root fails before changing the valid web profile or installing files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-profile-shape-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'dsh'), dest = path.join(root, 'plugin');
  const web = path.join(home, 'profiles', 'web'), desktop = path.join(home, 'profiles', 'desktop');
  const webManifest = '{"name":"working-profile","dependencies":{}}\n';
  for (const dir of [web, desktop]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(web, 'package.json'), webManifest);
  for (const value of ['[]', '42', '"profile"', 'null']) {
    await fs.writeFile(path.join(desktop, 'package.json'), value);
    for (const action of [[], ['--remove']]) {
      await assert.rejects(runCli([...action, '--dsh-home', home, '--plugin-home', dest]), /DSH package\.json/);
      assert.equal(await fs.readFile(path.join(web, 'package.json'), 'utf8'), webManifest);
      assert.equal(await fs.readFile(path.join(desktop, 'package.json'), 'utf8'), value);
      assert.deepEqual(await fs.readdir(web), ['package.json']);
      await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
    }
  }
});
