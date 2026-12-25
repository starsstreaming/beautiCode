import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { installWorkBuddy } from '../../../scripts/wb-setup.mjs';
import { renderWindowsStartupVbs } from '../../../scripts/portable-runtime.mjs';

function fixture(t, { running = true, clean = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb guardian upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const join = name => path.join(root, name);
  const win = process.platform === 'win32';
  const entrypoint = 'scripts/wb-cdp-runner.mjs';
  const versionRoot = id => join('versions/' + id);
  const runner = id => path.join(versionRoot(id), entrypoint);
  const runtime = { host: 'workbuddy', hostRoot: root, version: 'new', activeRoot: versionRoot('new'),
    launcher: join(win ? 'launcher.ps1' : 'launcher.sh'), pointerPath: join('current.json'), entrypoint };
  const pidFile = join('wb-runner.pid');
  const portFile = join('port.json');
  const startupVbs = join('startup.vbs');
  const startup = renderWindowsStartupVbs({ launcher: runtime.launcher, args: ['--watchdog'] });
  const pointer = version => JSON.stringify({ schema: 'beauticode.runtime/v1', host: 'workbuddy', version, entrypoint });
  const read = name => fs.existsSync(name) ? fs.readFileSync(name, 'utf8') : null;
  const snapshot = () => [runtime.launcher, runtime.pointerPath, portFile, startupVbs].map(read);
  for (const version of ['old', 'new']) {
    fs.mkdirSync(path.dirname(runner(version)), { recursive: true });
    fs.writeFileSync(runner(version), '');
  }
  if (!clean) {
    fs.writeFileSync(runtime.pointerPath, pointer('old'));
    fs.writeFileSync(runtime.launcher, 'old launcher');
    fs.writeFileSync(portFile, '{"port":9335}');
    fs.writeFileSync(startupVbs, startup);
  }
  const before = snapshot();
  const live = new Map();
  const events = [];
  const register = (version, pid) => {
    const image = join(win ? 'node.exe' : 'node');
    const record = { schema: 'beauticode.wb-runner/v1', pid, pidFile, runner: runner(version),
      image, startedAtMs: Date.now(), createdAtMs: Date.now() };
    fs.writeFileSync(pidFile, JSON.stringify(record));
    live.set(pid, { pid, image, commandLine: '"' + image + '" "' + record.runner + '" --watchdog',
      createdAtMs: record.createdAtMs });
  };
  if (running && !clean) register('old', 101);
  const options = {
    platform: win ? 'win32' : 'linux', runtime, pidFile, stableHostRoot: root, portFile, startupVbs,
    port: '9336', portText: '{"port":9336}', expectedLauncher: 'new launcher',
    guardianTimeoutMs: 250, guardianPollMs: 5,
    readGuardianProcess: pid => live.get(pid) ?? null,
    install() {
      fs.writeFileSync(startupVbs, startup);
      return { rollback() {
        events.push('undo');
        if (clean) fs.unlinkSync(startupVbs);
      } };
    },
    activate() {
      fs.writeFileSync(runtime.pointerPath, pointer('new'));
      fs.writeFileSync(runtime.launcher, 'new launcher');
    },
    stopManagedDaemon() {
      if (!fs.existsSync(pidFile)) return;
      const pid = JSON.parse(read(pidFile)).pid;
      events.push('stop:' + pid);
      live.delete(pid);
      fs.unlinkSync(pidFile);
    },
    startDaemon(rt, port) {
      const { version } = JSON.parse(read(runtime.pointerPath));
      events.push('start:' + version);
      assert.equal(version, rt.version);
      if (version === 'old') {
        assert.deepEqual(snapshot(), before);
        assert.equal(String(port), '9335');
        register('old', 303);
      }
    },
    broadcastEnvironment() {},
    discard() { events.push('discard'); },
  };
  return { options, register, events, live, snapshot, before, pidFile };
}

test('launcher success without registration restores configuration and restarts the previous guardian', async t => {
  const h = fixture(t);
  await assert.rejects(installWorkBuddy(h.options), /守护/);
  assert.deepEqual(h.snapshot(), h.before);
  assert.deepEqual([...h.live.keys()], [303]);
  assert.equal(h.events.filter(x => x === 'start:old').length, 1);
  assert.ok(h.events.indexOf('undo') < h.events.indexOf('start:old'));
  assert.ok(h.events.includes('discard'));
});

for (const clean of [false, true]) {
  test('registration timeout does not start a previously idle guardian, clean install=' + clean, async t => {
    const h = fixture(t, { running: false, clean });
    await assert.rejects(installWorkBuddy(h.options), /守护/);
    assert.deepEqual(h.snapshot(), h.before);
    assert.deepEqual(h.events, ['start:new', 'undo', 'discard']);
  });
}

test('a fresh guardian that remains alive commits once, even with no WorkBuddy window', async t => {
  const h = fixture(t);
  let probes = 0;
  const read = h.options.readGuardianProcess;
  h.options.readGuardianProcess = pid => { if (pid === 202) ++probes; return read(pid); };
  await installWorkBuddy({ ...h.options, startDaemon() { h.register('new', 202); } });
  assert.ok(probes >= 2);
  assert.deepEqual([...h.live.keys()], [202]);
  assert.deepEqual(h.events, ['stop:101']);
  assert.equal(JSON.parse(h.snapshot()[1]).version, 'new');
});

test('a candidate that disappears after registration is not a successful upgrade', async t => {
  const h = fixture(t);
  const read = h.options.readGuardianProcess;
  h.options.readGuardianProcess = pid => {
    const proc = read(pid);
    if (pid === 202) h.live.delete(pid);
    return proc;
  };
  const launch = h.options.startDaemon;
  await assert.rejects(installWorkBuddy({ ...h.options, startDaemon(rt, port) {
    if (rt.version === 'new') h.register('new', 202);
    else launch(rt, port);
  } }), /守护/);
  assert.deepEqual(h.snapshot(), h.before);
  assert.deepEqual([...h.live.keys()], [303]);
});

test('a concurrent guardian with a different runtime is never accepted or killed', async t => {
  const h = fixture(t);
  await assert.rejects(installWorkBuddy({ ...h.options, startDaemon() { h.register('other', 404); } }));
  assert.deepEqual(h.snapshot(), h.before);
  assert.deepEqual([...h.live.keys()], [404]);
  assert.equal(JSON.parse(fs.readFileSync(h.pidFile)).pid, 404);
  assert.deepEqual(h.events.filter(x => x.startsWith('stop:')), ['stop:101']);
});

test('an old registration for the requested path cannot count as a new launch', async t => {
  const h = fixture(t, { running: false });
  await assert.rejects(installWorkBuddy({ ...h.options, startDaemon() {
    h.register('new', 202);
    const record = JSON.parse(fs.readFileSync(h.pidFile));
    fs.writeFileSync(h.pidFile, JSON.stringify({ ...record, startedAtMs: Date.now() - 60_000 }));
  } }), AggregateError);
  assert.deepEqual(h.snapshot(), h.before);
  assert.deepEqual([...h.live.keys()], [202]);
  assert.deepEqual(h.events, ['undo']);
});

test('an owner replaced during the final OS probe is preserved and prevents commit', async t => {
  const h = fixture(t);
  const read = h.options.readGuardianProcess;
  let probes = 0;
  h.options.readGuardianProcess = pid => {
    const proc = read(pid);
    if (pid === 202 && ++probes === 2) {
      h.live.delete(pid);
      h.register('other', 404);
    }
    return proc;
  };
  await assert.rejects(installWorkBuddy({ ...h.options, startDaemon() {
    h.register('new', 202);
  } }), AggregateError);
  assert.deepEqual(h.snapshot(), h.before);
  assert.deepEqual([...h.live.keys()], [404]);
  assert.equal(JSON.parse(fs.readFileSync(h.pidFile)).pid, 404);
});

test('failed previous guardian recovery is explicit and does not hide the install failure', async t => {
  const h = fixture(t);
  await assert.rejects(installWorkBuddy({ ...h.options, startDaemon(rt) {
    throw new Error(rt.version + ' launch failed');
  } }), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /new launch failed/);
    assert.ok(error.errors.some(e => /old launch failed/.test(e.message)));
    return true;
  });
  assert.deepEqual(h.snapshot(), h.before);
});

test('external pointer change blocks automatic restart and preserves the other installation', async t => {
  const h = fixture(t);
  await assert.rejects(installWorkBuddy({ ...h.options, startDaemon() {
    fs.writeFileSync(h.options.runtime.pointerPath, '{"version":"concurrent"}');
    throw new Error('launcher failed');
  } }), AggregateError);
  assert.equal(JSON.parse(h.snapshot()[1]).version, 'concurrent');
  assert.deepEqual(h.events, ['stop:101', 'undo']);
});
