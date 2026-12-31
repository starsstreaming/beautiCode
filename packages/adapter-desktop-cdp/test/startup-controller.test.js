import { spec, processRow, withPid, rowCmd } from './repair-fixture.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopStartupRepairController, DesktopStartupSnapshotTracker, classifyDesktopStartupProcess, repairDesktopProcess, startDesktopStartupRepairMonitor } from '../dist/index.js';


test('startup repair has an exclusive 10 second boundary and requires creation time', () => {
  const now = 2_000_000;
  assert.equal(classifyDesktopStartupProcess(processRow(now - 9_999), now), 'repair-now');
  assert.equal(classifyDesktopStartupProcess(processRow(now - 10_000), now), 'ignore-stale');
  assert.equal(classifyDesktopStartupProcess(processRow(null), now), 'ignore-stale');
  assert.equal(classifyDesktopStartupProcess(processRow(now - 1, 9341), now), 'wait-for-cdp');
});

test('startup repair deduplicates a PID and creation-time pair', async () => {
  let calls = 0;
  const row = processRow(1000);
  const controller = new DesktopStartupRepairController(async () => { calls++; return 'verified'; }, () => 1001);
  assert.equal(await controller.observe(row), 'repaired');
  assert.equal(await controller.observe(row), 'already-handled');
  assert.equal(calls, 1);
});

test('A02 repair refuses lossy profiles, failed enumeration and launch at the exact deadline', async () => {
  const profile = (pid, dir) => ({
    ...processRow(99_500), pid, commandLine: rowCmd() + ' --user-data-dir=' + dir,
  });
  const good = profile(10, 'D:\\Teams\\Alices');
  const unreadable = profile(10, 'D:\\\uFFFD');
  for (const [first, replacement, delay, expected] of [
    [unreadable, { ...unreadable, pid: 11 }, 0, []],
    [good, profile(11, "D:\\Team's\\Alice's"), 0, [10]],
    [good, { ...unreadable, pid: 11 }, 0, [10]],
    [good, new Error('CIM unavailable'), 0, [10]],
    [good, null, 9900, [10]],
    [good, null, 9899, [10, 'launch']],
  ]) {
    const calls = [];
    let clock = 100_000;
    let count = 0;
    const result = await repairDesktopProcess({ ...spec, restartDelayMs: 1200 }, first, undefined, {
      listProcesses: async () => {
        if (++count === 1) return [first];
        if (replacement instanceof Error) throw replacement;
        return count === 2 && replacement ? [replacement] : [];
      },
      terminate: async (row) => { calls.push(row.pid); return true; },
      forceTerminate: async (row) => { calls.push(-row.pid); return true; },
      launch: async () => { calls.push('launch'); },
      waitForCdp: async () => null, exists: () => true, pickPort: async () => 9346,
      now: () => clock, sleep: async (ms) => { clock += ms + (ms === 1200 ? delay : 0); },
    });
    assert.deepEqual(calls, expected);
    assert.equal(result, expected.includes('launch') ? 'launched' : 'failed');
  }
});

test('a blind process created by a controlled relaunch is not restarted again across transient empty snapshots', async () => {
  let now = 1_000;
  let calls = 0;
  const controller = new DesktopStartupRepairController(
    async () => { calls++; return 'launched'; }, () => now,
  );
  assert.equal(await controller.observe(processRow(now)), 'repaired');
  now += 100;
  const replacement = withPid(processRow(now), 43);
  controller.observeSnapshot([replacement]);
  assert.equal(await controller.observe(replacement), 'repair-suppressed');
  assert.equal(calls, 1);
  // Transient empty snapshot must NOT reset budget.
  controller.observeSnapshot([]);
  now += 100;
  assert.equal(await controller.observe(withPid(processRow(now), 44)), 'repair-suppressed');
  assert.equal(calls, 1);
  // Sustained user close (>= 2 empty snapshots across >= 2000ms) DOES allow next user launch.
  controller.observeSnapshot([]);
  now += 2_100;
  controller.observeSnapshot([]);
  now += 100;
  assert.equal(await controller.observe(withPid(processRow(now), 45)), 'repaired');
  assert.equal(calls, 2);
});

test('a failed repair does not long-suppress a different process generation', async () => {
  let now = 1_000;
  let calls = 0;
  const controller = new DesktopStartupRepairController(
    async () => { calls++; return 'failed'; },
    () => now,
    10_000,
    60_000,
  );
  assert.equal(await controller.observe(processRow(now)), 'repair-failed');
  now += 12_000;
  assert.equal(
    await controller.observe(withPid(processRow(now), 43)),
    'repair-failed',
  );
  assert.equal(calls, 2);
});

test('a failed repair never restarts the same process generation twice', async () => {
  let now = 1_000;
  let calls = 0;
  const row = processRow(now);
  const controller = new DesktopStartupRepairController(
    async () => { calls++; return 'failed'; },
    () => now,
    10_000,
    60_000,
    100,
  );
  assert.equal(await controller.observe(row), 'repair-failed');
  now += 100;
  assert.equal(await controller.observe(row), 'already-handled');
  now += 100;
  assert.equal(await controller.observe(row), 'already-handled');
  assert.equal(calls, 1);
});

test('event and snapshot after a failed repair share the same one-attempt decision', async () => {
  let calls = 0;
  const row = processRow(1_000);
  const controller = new DesktopStartupRepairController(async () => { calls++; return 'failed'; }, () => 1_001);
  const tracker = new DesktopStartupSnapshotTracker((observed) => controller.observe(observed));
  assert.equal(await controller.observe(row), 'repair-failed');
  await tracker.observeSnapshot([row]);
  await tracker.observeSnapshot([row]);
  assert.equal(calls, 1);
});

test('persistent snapshots wait for a stable PID and creation-time pair', async () => {
  let calls = 0;
  const tracker = new DesktopStartupSnapshotTracker(async () => { calls++; });
  const createdAtMs = Date.now() - 1_000;
  const row = processRow(createdAtMs);

  // A bootstrap process may disappear before the next snapshot. It must not
  // be repaired merely because one event mentioned its PID.
  await tracker.observeSnapshot([row]);
  assert.equal(calls, 0);
  await tracker.observeSnapshot([]);
  await tracker.observeSnapshot([withPid(row, 43)]);
  assert.equal(calls, 0);
  await tracker.observeSnapshot([withPid(row, 43)]);
  assert.equal(calls, 1);
});

test('persistent snapshot tracker preserves startup safety decisions', async () => {
  let now = 100_000;
  let repairs = 0;
  const controller = new DesktopStartupRepairController(
    async () => { repairs++; },
    () => now,
  );
  const tracker = new DesktopStartupSnapshotTracker((row) => controller.observe(row));

  await tracker.observeSnapshot([{ ...processRow(now - 1_000), pid: 42 }]);
  await tracker.observeSnapshot([{ ...processRow(now - 1_000), pid: 42 }]);
  await tracker.observeSnapshot([{ ...processRow(now - 1_000, 9341), pid: 43 }]);
  await tracker.observeSnapshot([{ ...processRow(now - 1_000, 9341), pid: 43 }]);
  await tracker.observeSnapshot([{ ...processRow(now - 10_000), pid: 44 }]);
  await tracker.observeSnapshot([{ ...processRow(now - 10_000), pid: 44 }]);
  await tracker.observeSnapshot([]); // user close: no host means no launch callback
  assert.equal(repairs, 1);
});

test('repair transaction absorbs a replacement no-CDP PID before controlled launch', async () => {
  const oldRow = { ...processRow(1000), pid: 42, commandLine: '"C:\\Apps\\Cursor\\Cursor.exe" --start_time=123' };
  const replacement = { ...processRow(1001), pid: 43 };
  const snapshots = [[oldRow], [oldRow], [replacement], []];
  const killed = [];
  const events = [];
  let launchArgs = '';
  const result = await repairDesktopProcess(spec, oldRow, undefined, {
    listProcesses: async () => snapshots.shift() || [],
    terminate: async (row) => { killed.push(`${row.pid}:${row.createdAtMs}`); events.push(`kill:${row.pid}`); return true; },
    pickPort: async () => 9341,
    launch: async (_executable, _port, originalArguments) => { launchArgs = originalArguments; events.push('launch'); },
    waitForCdp: async () => ({ port: 9341, browserUrl: 'http://127.0.0.1:9341', browser: 'Chrome/test', target: { id: '1', type: 'page', url: spec.targetUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:9341/devtools/page/1' } }),
    sleep: async () => {},
    now: () => 1001,
    exists: () => true,
  });
  assert.equal(result, 'launched');
  assert.deepEqual(killed, ['42:1000', '43:1001']);
  assert.equal(events.at(-1), 'launch');
  assert.equal(launchArgs, '--start_time=123');
});

test('attach-only hosts leave both original and replacement processes alone', async () => {
  const rows = [{ ...processRow(1000), pid: 42 }, { ...processRow(1001), pid: 43 }];
  const attachOnly = { ...spec, startupRepair: false };
  const fail = () => assert.fail('attach-only startup must never inspect, stop or relaunch a process');
  for (const row of rows) {
    assert.equal(await repairDesktopProcess(attachOnly, row, undefined, {
      listProcesses: fail, terminate: fail, forceTerminate: fail, launch: fail, pickPort: fail,
    }), 'deferred');
  }
  const monitor = startDesktopStartupRepairMonitor(attachOnly, { warn: fail, info: fail });
  monitor.close();
});

test('repair waits for two empty snapshots before controlled launch', async () => {
  const oldRow = { ...processRow(1000), pid: 42 };
  const snapshots = [[oldRow], [oldRow], [], [], []];
  let reads = 0;
  const result = await repairDesktopProcess(spec, oldRow, undefined, {
    listProcesses: async () => { reads++; return snapshots.shift() || []; },
    terminate: async () => true,
    pickPort: async () => 9341,
    launch: async () => {},
    waitForCdp: async () => ({ port: 9341, browserUrl: 'http://127.0.0.1:9341', browser: 'Chrome/test', target: { id: '1', type: 'page', url: spec.targetUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:9341/devtools/page/1' } }),
    sleep: async () => {},
    now: () => 1001,
    exists: () => true,
  });
  assert.equal(result, 'launched');
  assert.equal(reads, 4);
});

test('repair escalates to force-kill only after graceful close leaves the same generation', async () => {
  const row = { ...processRow(1000), pid: 42 };
  const snapshots = [[row], [row], [row], [row], [], [], []];
  const events = [];
  let now = 1001;
  const result = await repairDesktopProcess(spec, row, undefined, {
    listProcesses: async () => snapshots.shift() || [],
    terminate: async () => { events.push('graceful'); return true; },
    forceTerminate: async () => { events.push('force'); return true; },
    pickPort: async () => 9341,
    launch: async () => { events.push('launch'); },
    waitForCdp: async () => ({ port: 9341, browserUrl: 'http://127.0.0.1:9341', browser: 'Chrome/test', target: { id: '1', type: 'page', url: spec.targetUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:9341/devtools/page/1' } }),
    sleep: async () => { now += 1_000; },
    now: () => now,
    exists: () => true,
  });
  assert.equal(result, 'launched');
  assert.deepEqual(events, ['graceful', 'force', 'launch']);
});

test('repair transaction fails closed when forwarded CDP port never opens', async () => {
  const row = processRow(1000);
  const events = [];
  const result = await repairDesktopProcess(spec, row, undefined, {
    listProcesses: async () => events.length ? [] : [row],
    terminate: async () => { events.push('kill'); return true; },
    pickPort: async () => 9341,
    launch: async () => { events.push('launch'); },
    waitForCdp: async () => null,
    sleep: async () => {},
    now: () => 1001,
    exists: () => true,
  });
  assert.equal(result, 'launched');
  assert.deepEqual(events, ['kill', 'launch']);
});
