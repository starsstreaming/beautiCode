import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getHostStatus, getAllStatus } from '../src/index.mjs';
import { stageDshPlugin } from '../../../scripts/pack-dsh-plugin.mjs';

test('DSH status requires an actual plugin entry and active wiring, without claiming live readiness', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dsh-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const opts = { home: root, env: { DSH_HOME: root }, platform: 'linux', runtimeRoot: root };
  const patch = path.join(root, 'cordis.patch.yml');
  fs.writeFileSync(patch, '[]');
  assert.equal(getHostStatus('dsh', opts).installed, false);
  const plugin = path.join(root, 'plugins', 'beauticode-dsh');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ name: 'beauticode-dsh', version: 'fixture' }));
  fs.writeFileSync(path.join(plugin, 'index.mjs'), '');
  assert.equal(getHostStatus('dsh', opts).installed, false);
  const wire = `- insert:\n    - id: beauticode-bridge\n      name: '${pathToFileURL(path.join(plugin, 'index.mjs')).href}'\n      inject: [webServer]\n`;
  fs.writeFileSync(patch, wire);
  assert.equal(getHostStatus('dsh', opts).installed, true);
  assert.equal(getAllStatus(opts).hosts.find(h => h.host === 'dsh').readiness, 'plugin-wired');
  fs.writeFileSync(patch, '---\n' + wire.replace(/^(?=.)/gm, '  ') + '...\n');
  assert.equal(getHostStatus('dsh', opts).installed, true);
  fs.writeFileSync(patch, wire.replace('- insert:', '- remove:'));
  assert.equal(getHostStatus('dsh', opts).installed, false);
  fs.writeFileSync(patch, wire + '      disabled: true\n');
  assert.equal(getHostStatus('dsh', opts).installed, false);
  fs.writeFileSync(patch, wire);
  fs.unlinkSync(path.join(plugin, 'index.mjs'));
  assert.equal(getHostStatus('dsh', opts).installed, false);
});

test('DSH status follows the profile dependency to the bundled bridge patch', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dsh-bundle-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profiles', 'web');
  const plugin = path.join(profile, 'node_modules', 'beauticode-dsh');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ name: 'beauticode-dsh', version: 'fixture' }));
  fs.writeFileSync(path.join(plugin, 'index.mjs'), '');
  fs.writeFileSync(path.join(plugin, 'cordis.patch.yml'), '- insert:\n    - id: beauticode-bridge\n      name: beauticode-dsh\n      inject: [webServer]\n');
  const manifest = path.join(profile, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ dependencies: { 'beauticode-dsh': `link:${plugin.replaceAll('\\', '/')}` } }));
  const opts = { home: root, env: { DSH_HOME: root }, platform: 'linux', runtimeRoot: root };
  assert.equal(getHostStatus('dsh', opts).installed, false);
  const configured = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  configured.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base', 'beauticode-dsh'] } };
  fs.writeFileSync(manifest, JSON.stringify(configured));
  assert.equal(getHostStatus('dsh', opts).installed, true);
  assert.equal(getAllStatus(opts).hosts.find(h => h.host === 'dsh').readiness, 'plugin-wired');
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '- remove:\n    - id: beauticode-bridge\n');
  assert.equal(getHostStatus('dsh', opts).installed, false);
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '# beauticode-bridge is loaded by the bundle\n[]\n');
  assert.equal(getHostStatus('dsh', opts).installed, true);
  fs.unlinkSync(path.join(profile, 'cordis.patch.yml'));
  fs.writeFileSync(manifest, JSON.stringify({ dependencies: { 'beauticode-dsh': 'link:./foreign' } }));
  assert.equal(getHostStatus('dsh', opts).installed, false);
  fs.writeFileSync(manifest, '{}');
  assert.equal(getHostStatus('dsh', opts).installed, false);
});

test('a staged DSH CLI install into an existing temporary profile is recognized', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dsh-installed-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, 'plugin');
  await stageDshPlugin(plugin, { build: false });
  const home = path.join(root, 'home');
  const profile = path.join(home, 'profiles', 'web');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), '{"private":true}');
  const { runCli } = await import(pathToFileURL(path.join(plugin, 'cli.js')).href);
  await runCli(['--dsh-home', home, '--plugin-home', path.join(root, 'installed-plugin')]);
  const status = getHostStatus('dsh', { home: root, env: { DSH_HOME: home }, platform: process.platform, runtimeRoot: root });
  assert.equal(status.installed, true);
  const patch = path.join(profile, 'cordis.patch.yml');
  assert.match(fs.readFileSync(patch, 'utf8'), /id: beauticode-bridge/);
  const manifest = path.join(profile, 'package.json');
  const configured = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  configured.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base', 'beauticode-dsh'] } };
  fs.writeFileSync(manifest, JSON.stringify(configured));
  await runCli(['--dsh-home', home, '--plugin-home', path.join(root, 'installed-plugin')]);
  assert.doesNotMatch(fs.readFileSync(patch, 'utf8'), /id: beauticode-bridge/);
  delete configured.dependencies;
  fs.writeFileSync(manifest, JSON.stringify(configured));
  await runCli(['--remove', '--dsh-home', home, '--plugin-home', path.join(root, 'installed-plugin')]);
  const after = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepEqual(after.dsh.profile.bundles, ['@deepseek-ai/dsh-base']);
});

test("desktop-only wiring is detected and does not imply web is configured", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"bc-only-desktop-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const profile = path.join(root,"profiles","desktop");
  fs.mkdirSync(profile,{recursive:true});
  fs.writeFileSync(path.join(profile,"package.json"),"{}");
  const {runCli} = await import("../../../integrations/deepseek-harness/cli.js");
  const args = ["--profile","desktop","--dsh-home",root,"--plugin-home",path.join(root,"plugin")];
  const status = () => getHostStatus("dsh",{home:root,env:{DSH_HOME:root},platform:process.platform,runtimeRoot:root});
  assert.equal((await runCli(args)).webConfigured,false);
  assert.equal(status().installed,true);
  await runCli(["--remove",...args]);
  assert.equal(status().installed,false);
});

test('DSH CLI wires and cleans both web and desktop profiles when present', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dsh-desktop-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, 'plugin');
  await stageDshPlugin(plugin, { build: false });
  const home = path.join(root, 'home');
  const webProfile = path.join(home, 'profiles', 'web');
  const desktopProfile = path.join(home, 'profiles', 'desktop');
  for (const dir of [webProfile, desktopProfile]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true,"dependencies":{}}');
  }
  const { runCli } = await import(pathToFileURL(path.join(plugin, 'cli.js')).href);
  const installedPlugin = path.join(root, 'installed-plugin');
  await runCli(['--profile', 'all', '--dsh-home', home, '--plugin-home', installedPlugin]);
  assert.match(fs.readFileSync(path.join(webProfile, 'cordis.patch.yml'), 'utf8'), /id: beauticode-bridge/);
  assert.match(fs.readFileSync(path.join(desktopProfile, 'cordis.patch.yml'), 'utf8'), /id: beauticode-bridge/);
  assert.equal(fs.existsSync(path.join(desktopProfile, 'node_modules', 'beauticode-dsh')), true);
  assert.equal(getHostStatus('dsh', { home: root, env: { DSH_HOME: home }, platform: process.platform, runtimeRoot: root }).installed, true);

  await runCli(['--remove', '--profile', 'all', '--dsh-home', home, '--plugin-home', installedPlugin]);
  assert.doesNotMatch(fs.readFileSync(path.join(desktopProfile, 'cordis.patch.yml'), 'utf8'), /id: beauticode-bridge/);
  assert.equal(fs.existsSync(path.join(desktopProfile, 'node_modules', 'beauticode-dsh')), false);
});
