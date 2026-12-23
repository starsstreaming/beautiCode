import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { stageDesktopAggregate } from '../../../scripts/pack-desktop-aggregate.mjs';
import { verifyArtifactManifest } from '../../../scripts/artifact-manifest.mjs';
import { readPackResult } from '../../../scripts/npm-pack-result.mjs';

test('packaging accepts one expected archive from npm 11 arrays and npm 12 name maps', () => {
  const name = 'beauticode-desktop';
  const artifact = { name, version: '1.1.0-rc.0', filename: 'beauticode-desktop-1.1.0-rc.0.tgz' };
  for (const result of [[artifact], { [name]: artifact }]) {
    assert.deepEqual(readPackResult(JSON.stringify(result), name), artifact);
  }
  for (const result of [[], {}, null, [artifact, artifact], { other: artifact },
    [{ ...artifact, name: 'other' }], [{ ...artifact, filename: '../other.tgz' }]]) {
    assert.throws(() => readPackResult(JSON.stringify(result), name));
  }
});

test('packed tarball covers its full file inventory and detects modified content', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-phase1-pack-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage');
  await stageDesktopAggregate(stage, { build: false });
  const npm = process.env.npm_execpath || (process.platform === 'win32' ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : null);
  const pack = spawnSync(npm ? process.execPath : 'npm', npm ? [npm, 'pack', '--ignore-scripts', '--json'] : ['pack', '--ignore-scripts', '--json'], { cwd: stage, encoding: 'utf8', windowsHide: true });
  assert.equal(pack.status, 0, pack.stderr);
  const artifact = readPackResult(pack.stdout, 'beauticode-desktop');
  const unpack = path.join(root, 'unpacked');
  await fs.mkdir(unpack);
  const extracted = spawnSync('tar', ['-xf', path.join(stage, artifact.filename), '-C', unpack], { encoding: 'utf8', windowsHide: true });
  assert.equal(extracted.status, 0, extracted.stderr);
  const pkg = path.join(unpack, 'package');
  const receipt = await verifyArtifactManifest(pkg);
  assert.equal(receipt.schema, 'beauticode.build/v2');
  assert.match(receipt.sourceCommit, /^[a-f0-9]{40}$/);
  assert.equal(receipt.packageVersion, artifact.version);
  const embeddedManifest = 'runtime/dsh/build-manifest.json';
  assert.match(receipt.files[embeddedManifest], /^[a-f0-9]{64}$/);
  const bundledDesktop = await import(pathToFileURL(path.join(pkg, 'runtime/desktop/packages/adapter-desktop-cdp/dist/runtime.js')).href);
  assert.equal(typeof bundledDesktop.buildDesktopBackgroundInjection, 'function');
  const extra = path.join(pkg, 'unlisted.txt');
  await fs.writeFile(extra, 'unexpected file');
  await assert.rejects(verifyArtifactManifest(pkg), /Artifact mismatch: unlisted\.txt/);
  await fs.unlink(extra);
  const embedded = path.join(pkg, embeddedManifest);
  const contents = await fs.readFile(embedded);
  await fs.appendFile(embedded, '\n');
  await assert.rejects(verifyArtifactManifest(pkg), /Artifact mismatch: runtime\/dsh\/build-manifest\.json/);
  await fs.writeFile(embedded, contents);
  const linked = path.join(pkg, 'outside');
  await fs.symlink(stage, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(verifyArtifactManifest(pkg), /Unsupported artifact entry: outside/);
  await fs.unlink(linked);
  await fs.appendFile(path.join(pkg, 'runtime/dsh/cli.js'), '\n// tampered\n');
  await assert.rejects(verifyArtifactManifest(pkg), /Artifact mismatch/);
  t.diagnostic(`tarball ${artifact.filename}; integrity ${artifact.integrity}; ${artifact.entryCount} files`);
});
