import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findWindowsRunnerPids,
  installWorkBuddy,
  startDaemon,
  stopManagedDaemon,
  uninstallManagedWorkBuddy,
} from '../../../scripts/wb-setup.mjs';

const FAKE_PID_FILE = 'C:\\Users\\fixture\\AppData\\Roaming\\beauticode\\wb-runner.pid';
const FAKE_LOG_FILE = 'C:\\Users\\fixture\\AppData\\Local\\beauticode\\logs\\wb-runner.log';
const FAKE_RUNNER = 'C:\\fixture\\repo\\scripts\\wb-cdp-runner.mjs';
const FAKE_STABLE_ROOT = 'C:\\Users\\fixture\\AppData\\Local\\beautiCode\\runtime\\workbuddy';
const FAKE_NODE = 'C:\\Program Files\\nodejs\\node.exe';

const ownerRecord = (pid, startedAtMs = 1_700_000_000_000) => JSON.stringify({
  schema: 'beauticode.wb-runner/v1',
  pid,
  startedAtMs,
  image: FAKE_NODE,
  runner: FAKE_RUNNER,
  pidFile: FAKE_PID_FILE,
});

function createHarness({ pidText, symlink = false, onSpawnSync } = {}) {
  const files = new Map();
  const symlinks = new Set();
  if (pidText !== undefined) {
    files.set(FAKE_PID_FILE, pidText);
    if (symlink) symlinks.add(FAKE_PID_FILE);
  }
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const calls = [];
  let listed = [];
  const spawnCalls = [];
  let unlinked = 0;

  const fs = {
    lstatSync(p) {
      if (!files.has(p)) throw enoent(p);
      const isSym = symlinks.has(p);
      return { isFile: () => !isSym, isSymbolicLink: () => isSym };
    },
    readFileSync(p) {
      if (!files.has(p)) throw enoent(p);
      return files.get(p);
    },
    unlinkSync(p) {
      if (!files.has(p)) throw enoent(p);
      unlinked += 1;
      files.delete(p);
      symlinks.delete(p);
    },
    mkdirSync() {},
    openSync: () => 99,
    closeSync() {},
  };

  const spawnSync = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const result = onSpawnSync(cmd, args, options, { files, fs });
    if (cmd === 'powershell.exe') listed = String(result.stdout ?? '').trim().split(/\s+/).map(Number);
    return result;
  };

  const spawn = (command, args, options) => {
    const child = { pid: 7777, unrefCalled: false, unref() { child.unrefCalled = true; } };
    spawnCalls.push({ command, args, options, child });
    return child;
  };

  const deps = {
    platform: 'win32',
    pidFile: FAKE_PID_FILE,
    logFile: FAKE_LOG_FILE,
    runner: FAKE_RUNNER,
    stableHostRoot: FAKE_STABLE_ROOT,
    node: FAKE_NODE,
    port: '9335',
    env: {},
    fs,
    spawnSync,
    inspectWindowsProcess: pid => listed.includes(pid)
      ? { found: true, process: { pid, image: FAKE_NODE, commandLine: `node "${FAKE_RUNNER}" --watchdog`, createdAtMs: 1_700_000_000_000 } }
      : { found: false, process: null },
    spawn,
    log: () => {},
  };

  return { files, calls, spawnCalls, deps, get unlinked() { return unlinked; } };
}

test('preserves PID record and aborts teardown/relaunch on query error, status-only failure, or timeout', () => {
  const initialRecord = ownerRecord(4242);
  const queryFailures = [
    {
      name: 'spawn error',
      result: {
        error: Object.assign(new Error('spawnSync powershell.exe -Command secret-query ENOENT'), { code: 'ENOENT' }),
        status: null,
        stdout: null,
      },
    },
    {
      name: 'status-only nonzero exit',
      result: { status: 1, stdout: '', stderr: 'WMI unavailable -Command secret-stderr' },
    },
    {
      name: 'timeout with null status',
      result: {
        error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        status: null,
        signal: 'SIGTERM',
        stdout: '',
      },
    },
    {
      name: 'codeless spawn error without leaking message',
      result: {
        error: new Error('raw -Command secret-query --watchdog'),
        status: null,
        stdout: '',
      },
    },
  ];

  for (const { name, result } of queryFailures) {
    const h = createHarness({ pidText: initialRecord, onSpawnSync: () => result });
    let teardownCalled = false;
    assert.throws(
      () => uninstallManagedWorkBuddy({ ...h.deps, teardown: () => { teardownCalled = true; } }),
      (err) => {
        assert.match(err.message, /无法查询 WorkBuddy 守护进程/);
        assert.doesNotMatch(err.message, /secret-query|secret-stderr|-Command|--watchdog/);
        return true;
      },
      name,
    );
    assert.equal(teardownCalled, false, `${name}: teardown must abort`);
    assert.equal(h.files.get(FAKE_PID_FILE), initialRecord, `${name}: PID must be preserved`);

    assert.throws(() => startDaemon(null, h.deps), /无法查询 WorkBuddy 守护进程/, name);
    assert.equal(h.spawnCalls.length, 0, `${name}: relaunch must abort`);
    assert.equal(h.files.get(FAKE_PID_FILE), initialRecord, `${name}: PID must remain preserved`);
    assert.ok(h.calls.every((c) => c.cmd === 'powershell.exe'), `${name}: taskkill must never run`);
  }
});

test('preserves PID record and aborts on malformed or DWORD-overflow PID output without echoing contents', () => {
  const initialRecord = ownerRecord(4242);
  const malformedOutputs = [
    'Get-CimInstance : Access denied\r\n',
    "powershell.exe -Command $runner='C:\\secret\\token' --watchdog\r\n",
    '4242abc\r\n',
    '4242 5353\r\n',
    '0\r\n',
    '0042\r\n',
    '-12\r\n',
    '4294967296\r\n',
    '999999999999999999999999\r\n',
    null,
  ];

  for (const stdout of malformedOutputs) {
    const h = createHarness({ pidText: initialRecord, onSpawnSync: () => ({ status: 0, stdout }) });
    let teardownCalled = false;
    assert.throws(
      () => uninstallManagedWorkBuddy({ ...h.deps, teardown: () => { teardownCalled = true; } }),
      (err) => {
        assert.match(err.message, /输出.*无效/);
        assert.doesNotMatch(err.message, /Access denied|secret|token|-Command|--watchdog|4242abc|4294967296/);
        return true;
      },
    );
    assert.equal(teardownCalled, false);
    assert.equal(h.files.get(FAKE_PID_FILE), initialRecord);
    assert.deepEqual(h.calls.map((c) => c.cmd), ['powershell.exe']);
  }
});

test('preserves PID record and aborts on taskkill status-only failure or timeout', () => {
  const initialRecord = ownerRecord(4242);
  const killFailures = [
    { status: 1 },
    {
      error: Object.assign(new Error('spawnSync taskkill secret-cmd ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      status: null,
      signal: 'SIGTERM',
    },
  ];

  for (const killResult of killFailures) {
    const h = createHarness({
      pidText: initialRecord,
      onSpawnSync: (cmd) => (cmd === 'powershell.exe' ? { status: 0, stdout: '4242\r\n' } : killResult),
    });
    let teardownCalled = false;
    assert.throws(
      () => uninstallManagedWorkBuddy({ ...h.deps, teardown: () => { teardownCalled = true; } }),
      (err) => {
        assert.match(err.message, /无法停止 WorkBuddy 守护进程 4242/);
        assert.doesNotMatch(err.message, /secret-cmd/);
        return true;
      },
    );
    assert.equal(teardownCalled, false);
    assert.equal(h.files.get(FAKE_PID_FILE), initialRecord);
    assert.deepEqual(h.calls.map((c) => c.cmd), ['powershell.exe', 'taskkill']);

    assert.throws(() => startDaemon(null, h.deps), /无法停止 WorkBuddy 守护进程 4242/);
    assert.equal(h.spawnCalls.length, 0);
    assert.equal(h.files.get(FAKE_PID_FILE), initialRecord);
  }
});

test('preserves PID record and aborts when guardian remains running after non-mutating recheck', () => {
  const initialRecord = ownerRecord(4242);
  for (const recheckOutput of ['4242\r\n', '5353\r\n']) {
    let queryCount = 0;
    const h = createHarness({
      pidText: initialRecord,
      onSpawnSync: (cmd) => (
        cmd === 'powershell.exe'
          ? { status: 0, stdout: ++queryCount === 1 ? '4242\r\n' : recheckOutput }
          : { status: 0, stdout: '' }
      ),
    });
    let teardownCalled = false;
    assert.throws(
      () => uninstallManagedWorkBuddy({ ...h.deps, teardown: () => { teardownCalled = true; } }),
      /仍在运行/,
    );
    assert.equal(teardownCalled, false);
    assert.equal(h.files.get(FAKE_PID_FILE), initialRecord);
    assert.deepEqual(h.calls.map((c) => c.cmd), ['powershell.exe', 'taskkill', 'powershell.exe']);
    assert.deepEqual(h.calls[1].args, ['/PID', '4242', '/T', '/F']);
  }
});

test('preserves PID record and aborts when non-mutating recheck query fails', () => {
  const initialRecord = ownerRecord(4242);
  let queryCount = 0;
  const h = createHarness({
    pidText: initialRecord,
    onSpawnSync: (cmd) => (
      cmd === 'powershell.exe'
        ? (++queryCount === 1 ? { status: 0, stdout: '4242\r\n' } : { status: 1, stdout: '' })
        : { status: 0, stdout: '' }
    ),
  });
  assert.throws(() => startDaemon(null, h.deps), /无法查询 WorkBuddy 守护进程/);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.files.get(FAKE_PID_FILE), initialRecord);
});

test('never removes a changed owner record when stale PID file is replaced during stop', () => {
  const staleRecord = ownerRecord(4242, 1_700_000_000_000);
  const replacementRecord = ownerRecord(6060, 1_700_000_050_000);
  let queryCount = 0;
  const h = createHarness({
    pidText: staleRecord,
    onSpawnSync: (cmd, _args, _opts, { files }) => {
      if (cmd === 'powershell.exe') return { status: 0, stdout: ++queryCount === 1 ? '4242\r\n' : '' };
      files.set(FAKE_PID_FILE, replacementRecord);
      return { status: 0, stdout: '' };
    },
  });
  let teardownCalled = false;
  assert.throws(
    () => uninstallManagedWorkBuddy({ ...h.deps, teardown: () => { teardownCalled = true; } }),
    /PID 记录已变更/,
  );
  assert.equal(teardownCalled, false);
  assert.equal(h.files.get(FAKE_PID_FILE), replacementRecord);
  assert.equal(h.unlinked, 0);
});

test('never removes a newly created owner record when PID file was absent before stop', () => {
  const newOwner = ownerRecord(6060, 1_700_000_060_000);
  const h = createHarness({
    onSpawnSync: (_cmd, _args, _opts, { files }) => {
      files.set(FAKE_PID_FILE, newOwner);
      return { status: 0, stdout: '' };
    },
  });
  assert.throws(() => startDaemon(null, h.deps), /PID 记录已变更/);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.files.get(FAKE_PID_FILE), newOwner);
  assert.equal(h.unlinked, 0);
});

test('replaces a stale PID record cleanly without killing the stale PID', () => {
  let queryCount = 0;
  const h = createHarness({
    pidText: ownerRecord(1111, 1_700_000_000_000),
    onSpawnSync: (cmd) => (
      cmd === 'powershell.exe'
        ? { status: 0, stdout: ++queryCount === 1 ? '2222\r\n' : '' }
        : { status: 0, stdout: '' }
    ),
  });

  startDaemon(null, h.deps);

  assert.equal(h.files.has(FAKE_PID_FILE), false);
  assert.deepEqual(
    h.calls.filter((c) => c.cmd === 'taskkill').map((c) => c.args),
    [['/PID', '2222', '/T', '/F']],
  );
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.spawnCalls[0].command, FAKE_NODE);
  assert.deepEqual(h.spawnCalls[0].args, [FAKE_RUNNER, '--watchdog']);
  assert.equal(h.spawnCalls[0].child.unrefCalled, true);
});

test('rejects and preserves a symlink at PID file without running query or taskkill', () => {
  const h = createHarness({
    pidText: ownerRecord(4242),
    symlink: true,
    onSpawnSync: () => ({ status: 0, stdout: '' }),
  });
  assert.throws(() => stopManagedDaemon(h.deps), /不是常规文件/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.files.has(FAKE_PID_FILE), true);
});

test('succeeds on clean stop, skips redundant tree kills, removes unchanged PID, and runs teardown', () => {
  let queryCount = 0;
  const h = createHarness({
    pidText: ownerRecord(4242),
    onSpawnSync: (cmd) => (
      cmd === 'powershell.exe'
        ? { status: 0, stdout: ++queryCount === 1 ? '4100\r\n4200\r\n' : '' }
        : { status: 0, stdout: '' }
    ),
  });
  let teardownCalled = false;
  uninstallManagedWorkBuddy({ ...h.deps, teardown: () => { teardownCalled = true; } });

  assert.equal(teardownCalled, true);
  assert.equal(h.files.has(FAKE_PID_FILE), false);
  // Process tree kill on 4100 already cleared 4200 on recheck; 4200 must not be killed redundantly.
  assert.deepEqual(h.calls.map((c) => c.cmd), ['powershell.exe', 'taskkill', 'powershell.exe']);
  assert.deepEqual(h.calls[1].args, ['/PID', '4100', '/T', '/F']);
  assert.equal(h.calls[0].options.timeout, 8_000);
  assert.equal(h.calls[1].options.timeout, 8_000);
});

test('succeeds when exiting guardian already removed its own PID record', () => {
  let queryCount = 0;
  const h = createHarness({
    pidText: ownerRecord(4242),
    onSpawnSync: (cmd, _args, _opts, { fs }) => {
      if (cmd === 'powershell.exe') return { status: 0, stdout: ++queryCount === 1 ? '4242\r\n' : '' };
      fs.unlinkSync(FAKE_PID_FILE);
      return { status: 0, stdout: '' };
    },
  });
  stopManagedDaemon(h.deps);
  assert.equal(h.files.has(FAKE_PID_FILE), false);
});

test('findWindowsRunnerPids excludes probing PowerShell $PID, keeps narrow scope, and accepts DWORD max PID', () => {
  assert.deepEqual(
    findWindowsRunnerPids(false, { platform: 'linux', spawnSync: () => { throw new Error('must not run'); } }),
    [],
  );

  for (const [nodeOnly, expectedNamePattern] of [
    [false, /\^\(node\|powershell\)\(\\\.exe\)\?\$/],
    [true, /\^node\(\\\.exe\)\?\$/],
  ]) {
    let captured;
    const pids = findWindowsRunnerPids(nodeOnly, {
      platform: 'win32',
      runner: FAKE_RUNNER,
      stableHostRoot: FAKE_STABLE_ROOT,
      spawnSync: (cmd, args, options) => {
        captured = { cmd, args, options };
        return { status: 0, stdout: '\uFEFF1024\r\n4294967295\n' };
      },
    });
    assert.deepEqual(pids, [1024, 4294967295]);
    assert.equal(captured.cmd, 'powershell.exe');
    assert.deepEqual(captured.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
    assert.equal(captured.options.timeout, 8_000);

    const script = captured.args[5];
    // The probing powershell.exe command line itself embeds both runner/stable paths and --watchdog,
    // so Where-Object must explicitly exclude $PID to avoid self-matching.
    assert.ok(script.toLowerCase().includes(FAKE_RUNNER.toLowerCase()));
    assert.ok(script.includes('--watchdog'));
    assert.match(script, /\$ErrorActionPreference='Stop'/);
    assert.match(script, /Where-Object\s*\{\s*\$_\.ProcessId\s+-ne\s+\$PID\s+-and\s+\$_\.Name\s+-match\s+'/);
    assert.match(script, expectedNamePattern);
    assert.match(script, /Contains\(\$needle\)/);
    assert.match(script, /Contains\(\$stableNeedle\)/);
  }
});

test('installWorkBuddy rolls back wiring, port, pointer, launcher and discards staged runtime when guardian stop fails', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-wb-install-stop-fail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = {
    pointerPath: path.join(root, 'current.json'),
    launcher: path.join(root, 'launcher.ps1'),
    version: 'v-new',
  };
  const portFile = path.join(root, 'workbuddy-port.json');
  fs.writeFileSync(runtime.pointerPath, '{"version":"v-old"}');
  fs.writeFileSync(runtime.launcher, 'old launcher');
  fs.writeFileSync(portFile, '{"port":9335}\n');

  let wired = false;
  let discarded = false;
  let spawned = false;
  let broadcasts = 0;

  await assert.rejects(
    installWorkBuddy({
      platform: 'win32',
      runtime,
      expectedLauncher: 'new launcher',
      portFile,
      portText: '{"port":9336}\n',
      install: () => {
        wired = true;
        return { rollback() { wired = false; } };
      },
      activate: () => {
        fs.writeFileSync(runtime.launcher, 'new launcher');
        fs.writeFileSync(runtime.pointerPath, '{"version":"v-new"}');
      },
      discard: () => { discarded = true; },
      stopManagedDaemon: () => { throw new Error('无法停止 WorkBuddy 守护进程 4242（exit 1）。'); },
      startDaemon: () => { spawned = true; },
      broadcastEnvironment: () => { broadcasts += 1; },
    }),
    /无法停止 WorkBuddy 守护进程 4242/,
  );

  assert.equal(wired, false, 'startup wiring and HKCU env must roll back');
  assert.equal(discarded, true, 'staged runtime must be discarded after rollback');
  assert.equal(spawned, false, 'new daemon must not spawn when old daemon stop failed');
  assert.equal(broadcasts, 1, 'Windows environment rollback must broadcast');
  assert.equal(fs.readFileSync(runtime.pointerPath, 'utf8'), '{"version":"v-old"}');
  assert.equal(fs.readFileSync(runtime.launcher, 'utf8'), 'old launcher');
  assert.equal(fs.readFileSync(portFile, 'utf8'), '{"port":9335}\n');
});

test('Windows cross-directory upgrade/uninstall stops verified old-dir guardian and preserves PID on query failure', () => {
  const oldRunner = 'D:\\old-beauticode\\scripts\\wb-cdp-runner.mjs';
  const crossDirRecord = JSON.stringify({
    schema: 'beauticode.wb-runner/v1',
    pid: 8181,
    startedAtMs: 1_700_000_000_000,
    createdAtMs: 1_700_000_000_050,
    image: FAKE_NODE,
    runner: oldRunner,
    pidFile: FAKE_PID_FILE,
  });

  // 1. Verified cross-directory guardian is discovered via PID record, killed, re-verified, and PID removed.
  let alive = true;
  const h1 = createHarness({
    pidText: crossDirRecord,
    onSpawnSync: (cmd) => {
      if (cmd === 'powershell.exe') return { status: 0, stdout: '' };
      alive = false;
      return { status: 0, stdout: '' };
    },
  });
  let teardownCalled = false;
  uninstallManagedWorkBuddy({
    ...h1.deps,
    inspectWindowsProcess: (pid) => (
      alive && pid === 8181
        ? {
            found: true,
            process: {
              pid: 8181,
              image: FAKE_NODE,
              commandLine: `"${FAKE_NODE}" "${oldRunner}" --watchdog`,
              createdAtMs: 1_700_000_000_050,
            },
          }
        : { found: false, process: null }
    ),
    teardown: () => { teardownCalled = true; },
  });
  assert.equal(teardownCalled, true);
  assert.equal(h1.files.has(FAKE_PID_FILE), false);
  assert.deepEqual(
    h1.calls.filter((c) => c.cmd === 'taskkill').map((c) => c.args),
    [['/PID', '8181', '/T', '/F']],
  );

  // 2. If cross-directory process query fails, abort and retain PID record.
  const h2 = createHarness({
    pidText: crossDirRecord,
    onSpawnSync: () => ({ status: 0, stdout: '' }),
  });
  assert.throws(
    () => stopManagedDaemon({
      ...h2.deps,
      inspectWindowsProcess: () => { throw new Error('无法查询 WorkBuddy 守护进程（exit 1）。'); },
    }),
    /无法查询 WorkBuddy 守护进程/,
  );
  assert.equal(h2.files.get(FAKE_PID_FILE), crossDirRecord);

  // 3. Recycled or unrelated PID in cross-directory record must NOT be killed.
  const h3 = createHarness({
    pidText: crossDirRecord,
    onSpawnSync: () => ({ status: 0, stdout: '' }),
  });
  stopManagedDaemon({
    ...h3.deps,
    inspectWindowsProcess: () => ({
      found: true,
      process: {
        pid: 8181,
        image: 'C:\\Windows\\notepad.exe',
        commandLine: 'notepad.exe notes.txt',
        createdAtMs: 1_700_999_000_000,
      },
    }),
  });
  assert.deepEqual(h3.calls.filter((c) => c.cmd === 'taskkill'), []);
  assert.equal(h3.files.has(FAKE_PID_FILE), false);
});

test('Linux stopManagedDaemon fails closed on timeout and stops verified cross-directory guardian', () => {
  const linuxPidFile = '/home/fixture/.config/beauticode/wb-runner.pid';
  const linuxStableRoot = '/home/fixture/.local/share/beautiCode/runtime/workbuddy';
  const oldRunner = '/opt/old-beauticode/scripts/wb-cdp-runner.mjs';
  const newRunner = '/opt/new-beauticode/scripts/wb-cdp-runner.mjs';
  const linuxNode = '/usr/bin/node';
  const recordText = JSON.stringify({
    schema: 'beauticode.wb-runner/v1',
    pid: 9001,
    startedAtMs: 1_700_000_000_000,
    image: linuxNode,
    runner: oldRunner,
    pidFile: linuxPidFile,
  });
  const liveProc = {
    pid: 9001,
    image: linuxNode,
    commandLine: `${linuxNode} ${oldRunner} --watchdog`,
    createdAtMs: 1_700_000_000_100,
  };

  // Timeout while process refuses to exit must throw and keep PID file.
  const files1 = new Map([[linuxPidFile, recordText]]);
  const fs1 = {
    lstatSync: (p) => { if (!files1.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { isFile: () => true, isSymbolicLink: () => false }; },
    readFileSync: (p) => files1.get(p),
    unlinkSync: (p) => files1.delete(p),
  };
  let killed = [];
  assert.throws(
    () => stopManagedDaemon({
      platform: 'linux',
      pidFile: linuxPidFile,
      runner: newRunner,
      stableHostRoot: linuxStableRoot,
      fs: fs1,
      readGuardianProcess: () => liveProc,
      kill: (pid, sig) => killed.push([pid, sig]),
      stopTimeoutMs: 5,
      pollIntervalMs: 1,
    }),
    /仍在运行/,
  );
  assert.deepEqual(killed, [[9001, 'SIGTERM']]);
  assert.equal(files1.get(linuxPidFile), recordText);

  // Clean exit stops cross-directory guardian and removes PID file.
  let alive = true;
  const files2 = new Map([[linuxPidFile, recordText]]);
  const fs2 = {
    lstatSync: (p) => { if (!files2.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { isFile: () => true, isSymbolicLink: () => false }; },
    readFileSync: (p) => files2.get(p),
    unlinkSync: (p) => files2.delete(p),
  };
  stopManagedDaemon({
    platform: 'linux',
    pidFile: linuxPidFile,
    runner: newRunner,
    stableHostRoot: linuxStableRoot,
    fs: fs2,
    readGuardianProcess: () => (alive ? liveProc : null),
    kill: () => { alive = false; },
    stopTimeoutMs: 50,
    pollIntervalMs: 1,
  });
  assert.equal(files2.has(linuxPidFile), false);
});

test('missing identity fields never authorize record cleanup or teardown', () => {
  for (const platform of ['win32', 'linux']) {
    const pidText = JSON.stringify({ ...JSON.parse(ownerRecord(8123)), runner: 'D:\\old\\scripts\\wb-cdp-runner.mjs' });
    const h = createHarness({ pidText, onSpawnSync: () => ({ status: 0, stdout: '' }) });
    for (const missing of ['image', 'commandLine', 'createdAtMs']) {
      const proc = { pid: 8123, image: FAKE_NODE, commandLine: 'node old --watchdog', createdAtMs: 1700000000000 };
      delete proc[missing];
      assert.throws(() => uninstallManagedWorkBuddy({
        ...h.deps, platform, readGuardianProcess: () => proc,
        inspectWindowsProcess: () => ({ found: true, process: proc }),
        kill: () => assert.fail('unexpected signal'), teardown: () => assert.fail('unexpected teardown'),
      }), /无法核实/);
      assert.equal(h.files.get(FAKE_PID_FILE), pidText);
      assert.ok(!h.calls.some(call => call.cmd === 'taskkill'));
    }
  }
});

test('startup rejection restores installation files without claiming the stopped guardian resumed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-failed-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = { launcher: path.join(root, 'launcher'), pointerPath: path.join(root, 'current'), version: 'next' };
  const portFile = path.join(root, 'port');
  const events = [];
  await assert.rejects(installWorkBuddy({
    platform: 'linux', runtime, portFile, portText: '9335', expectedLauncher: 'new',
    install: () => ({ rollback: () => events.push('rollback') }),
    activate: () => fs.writeFileSync(runtime.launcher, 'new'),
    stopManagedDaemon: () => events.push('stopped'),
    startDaemon: () => { throw new Error('launch failed'); },
    discard: () => events.push('discard'),
  }), /launch failed/);
  assert.deepEqual(events, ['stopped', 'rollback', 'discard']);
  assert.equal(fs.existsSync(portFile), false);
  assert.equal(fs.existsSync(runtime.launcher), false);
});

test('Linux shutdown accepts both a previously exited guardian and exit after SIGTERM', () => {
  const runner = '/opt/beauticode/scripts/wb-cdp-runner.mjs';
  const image = '/usr/bin/node';
  const pidFile = '/tmp/fixture/wb-runner.pid';
  const record = { schema: 'beauticode.wb-runner/v1', pid: 9001, image, runner, pidFile, createdAtMs: 1700000000100 };
  for (const state of ['Z', 'X']) for (const alreadyExited of [false, true]) {
    const h = createHarness();
    h.files.set(pidFile, JSON.stringify(record));
    const signals = [];
    let tornDown = false;
    uninstallManagedWorkBuddy({
      platform: 'linux', pidFile, runner, fs: h.deps.fs,
      readGuardianProcess: () => alreadyExited || signals.length
        ? { pid: 9001, state }
        : { ...record, state: 'S', commandLine: [image, runner, '--watchdog'].join(' ') },
      kill: (pid, signal) => signals.push([pid, signal]),
      teardown: () => { tornDown = true; },
      stopTimeoutMs: 5, pollIntervalMs: 1,
    });
    assert.deepEqual(signals, alreadyExited ? [] : [[9001, 'SIGTERM']]);
    assert.equal(h.files.has(pidFile), false);
    assert.equal(tornDown, true);
  }
});

test('macOS fallback installation must succeed before replacing the old guardian', async () => {
  const events = [];
  const options = {
    platform: 'darwin',
    stopManagedDaemon: async () => { await Promise.resolve(); events.push('stop'); },
    startDaemon: () => events.push('start'),
  };
  await assert.rejects(installWorkBuddy({
    ...options, installFallback: () => { throw new Error('macOS fallback install failed'); },
  }), /macOS fallback install failed/);
  assert.deepEqual(events, []);
  await installWorkBuddy({ ...options, installFallback: () => events.push('install') });
  assert.deepEqual(events, ['install', 'stop', 'start']);
});

test('Linux refuses teardown on truncated, legacy and incomplete ownership records', () => {
  const pidFile = '/fixture/wb-runner.pid';
  for (const raw of ['', '{"schema":', '1234', '{}', JSON.stringify({ schema: 'beauticode.wb-runner/v1', pid: 1234 })]) {
    const h = createHarness();
    h.files.set(pidFile, raw);
    const events = [];
    assert.throws(() => uninstallManagedWorkBuddy({
      platform: 'linux', fs: h.deps.fs, pidFile,
      readGuardianProcess: () => { events.push('query'); return null; },
      kill: () => events.push('signal'),
      teardown: () => events.push('teardown'),
    }), /记录|核实/);
    assert.equal(h.files.get(pidFile), raw);
    assert.deepEqual(events, []);
  }
  const h = createHarness();
  let teardown = false;
  uninstallManagedWorkBuddy({ platform: 'linux', fs: h.deps.fs, pidFile, teardown: () => { teardown = true; } });
  assert.equal(teardown, true);
});

test('failed launchctl commands reach the installer before the fallback guardian is replaced', async () => {
  const { runInNewContext } = await import('node:vm');
  const source = fs.readFileSync(new URL('../../../scripts/wb-setup.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function installMac('), source.indexOf('function uninstallMac('));
  for (const failed of ['load', 'setenv', null]) {
    const calls = [];
    const fallback = runInNewContext('(' + code + ')', {
      path, LAUNCHER_MAC: '/fixture/agent.plist', MAC_LOG: '/fixture/log', ENV_KEY: 'PORT', port: 9335,
      fs: { mkdirSync() {}, writeFileSync() {} }, macPlist: () => '', log() {},
      run(command) {
        const action = command.split(' ')[1];
        calls.push(action);
        return { ok: action !== failed };
      },
    });
    const install = installWorkBuddy({ platform: 'darwin', installFallback: fallback,
      stopManagedDaemon: () => calls.push('stop'), startDaemon: () => calls.push('start') });
    if (failed) {
      await assert.rejects(install, /launchctl|LaunchAgent/);
      assert.ok(!calls.includes('stop') && !calls.includes('start'));
    } else {
      await install;
      assert.deepEqual(calls.slice(-2), ['stop', 'start']);
    }
  }
});

test('Windows refuses teardown on truncated, legacy and incomplete ownership records', () => {
  const incompleteRecords = [
    '',
    '{"schema":',
    '1234',
    '{}',
    JSON.stringify({ schema: 'beauticode.wb-runner/v1', pid: 1234 }),
    JSON.stringify({ schema: 'beauticode.wb-runner/v1', pid: 1234, runner: FAKE_RUNNER, pidFile: FAKE_PID_FILE }),
    JSON.stringify({ schema: 'beauticode.wb-runner/v1', pid: 1234, startedAtMs: 1_700_000_000_000, runner: FAKE_RUNNER, pidFile: FAKE_PID_FILE }),
  ];
  for (const raw of incompleteRecords) {
    const h = createHarness({ pidText: raw, onSpawnSync: () => ({ status: 0, stdout: '' }) });
    let teardown = false;
    assert.throws(() => uninstallManagedWorkBuddy({
      ...h.deps,
      teardown: () => { teardown = true; },
    }), /记录|核实/);
    assert.equal(h.files.get(FAKE_PID_FILE), raw);
    assert.equal(h.calls.length, 0);
    assert.equal(teardown, false);
  }
  // Absent PID file still runs query and succeeds cleanly.
  const clean = createHarness({ onSpawnSync: () => ({ status: 0, stdout: '' }) });
  let teardown = false;
  uninstallManagedWorkBuddy({ ...clean.deps, teardown: () => { teardown = true; } });
  assert.equal(teardown, true);
});

test('startWindowsStartupVbs launches via CIM Win32_Process.Create and falls back to wscript.exe', async () => {
  const { startWindowsStartupVbs } = await import('../../../scripts/portable-runtime.mjs');
  const vbs = 'C:\\Users\\fixture\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\beauticode-wb-runner.vbs';

  // Rejects relative or unsafe paths before running any process.
  assert.throws(() => startWindowsStartupVbs('relative.vbs', { spawnSync: () => assert.fail('must not run') }), /无效/);
  assert.throws(() => startWindowsStartupVbs('C:\\bad"path.vbs', { spawnSync: () => assert.fail('must not run') }), /无效/);

  // Primary CIM path succeeds and returns PID without running fallback wscript.
  const calls1 = [];
  const res1 = startWindowsStartupVbs(vbs, {
    spawnSync: (cmd, args) => {
      calls1.push({ cmd, args });
      return { status: 0, stdout: '54321\r\n' };
    },
  });
  assert.deepEqual(res1, { ok: true, pid: 54321, method: 'cim' });
  assert.equal(calls1.length, 1);
  assert.equal(calls1[0].cmd, 'powershell.exe');
  assert.equal(calls1[0].args[4], '-EncodedCommand');
  const decoded = Buffer.from(calls1[0].args[5], 'base64').toString('utf16le');
  assert.match(decoded, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.ok(decoded.includes(vbs));

  // Fallback to wscript.exe //B when CIM fails.
  const calls2 = [];
  const res2 = startWindowsStartupVbs(vbs, {
    spawnSync: (cmd, args) => {
      calls2.push({ cmd, args });
      return cmd === 'powershell.exe' ? { status: 1, stdout: '' } : { status: 0 };
    },
  });
  assert.deepEqual(res2, { ok: true, pid: null, method: 'wscript' });
  assert.deepEqual(calls2.map(c => c.cmd), ['powershell.exe', 'wscript.exe']);
  assert.deepEqual(calls2[1].args, ['//B', vbs]);

  // Reports ok:false if both CIM and wscript fail.
  const res3 = startWindowsStartupVbs(vbs, { spawnSync: () => ({ status: 1 }) });
  assert.equal(res3.ok, false);
});

test('Windows startDaemon with stable runtime launches Startup VBS instead of spawning node directly', () => {
  const startupVbs = 'C:\\Users\\fixture\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\beauticode-wb-runner.vbs';
  const launched = [];
  const h = createHarness({ onSpawnSync: () => ({ status: 0, stdout: '' }) });
  startDaemon({ launcher: 'C:\\Users\\fixture\\AppData\\Local\\beautiCode\\runtime\\workbuddy\\launcher.ps1' }, {
    ...h.deps,
    skipStop: true,
    startupVbs,
    startWindowsStartupVbs: (target) => {
      launched.push(target);
      return { ok: true, pid: 8888, method: 'cim' };
    },
  });
  assert.deepEqual(launched, [startupVbs]);
  assert.equal(h.spawnCalls.length, 0, 'must not spawn npm-directory runner directly when stable runtime is present');

  assert.throws(() => startDaemon({ launcher: 'C:\\x\\launcher.ps1' }, {
    ...h.deps,
    skipStop: true,
    startupVbs,
    startWindowsStartupVbs: () => ({ ok: false, pid: null, method: 'none' }),
  }), /未能启动/);
});
