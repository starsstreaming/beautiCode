import assert from 'node:assert/strict';
import test from 'node:test';
import { createStartupRepairPipeline, repairDesktopProcess } from '../dist/index.js';

const spec = {
  kind: 'cursor', displayName: 'Cursor', processName: 'Cursor.exe',
  executableCandidates: ['C:\\Apps\\Cursor\\Cursor.exe'],
  defaultPort: 9341, candidatePorts: [9351],
  popupTopInset: 44,
  targetUrl: 'vscode-file://vscode-app/measured/workbench.html',
  targetRuntimeUrl: 'vscode-file://vscode-app/', mount: 'cursor',
  anchorSelector: '[data-action-id="marketplace"]', anchorText: 'Customize',
  strings: {},
  theme: {
    highContrastClassTokens: ['cursor-high-contrast', 'hc-black'],
    darkClassTokens: ['cursor-dark', 'vs-dark'],
    lightClassTokens: ['cursor-light'],
    rootAttribute: 'data-theme',
    darkAttributeValues: ['dark'],
    lightAttributeValues: ['light'],
    observeAttributes: ['class', 'data-theme'],
  },
  contract: { backdropSelectors: [], surfaceSelectors: [], flattenSelectors: [] },
};

const processRow = (createdAtMs, port = null) => ({
  pid: 42, name: 'Cursor.exe', executablePath: 'C:\\Apps\\Cursor\\Cursor.exe',
  commandLine: '"C:\\Apps\\Cursor\\Cursor.exe"', port, createdAtMs,
});

const withPid = (row, pid) => ({ ...row, pid });

test('A02: teardown rejects stale 50s, null-timestamp, mismatched, CDP-connected and multi-main replacements', async () => {
  const dwSpec = {
    ...spec,
    kind: 'doubaowork',
    displayName: '豆包工作',
    processName: 'DoubaoWork.exe',
    executableCandidates: ['C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe'],
    defaultPort: 9346,
    restartDelayMs: 1_200,
  };
  const makeRow = (pid, createdAtMs, overrides = {}) => ({
    pid,
    name: 'DoubaoWork.exe',
    executablePath: 'C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe',
    commandLine: '"C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe"',
    port: null,
    createdAtMs,
    ...overrides,
  });

  const cases = [
    { name: 'old-50s', now: 100_000, bad: [makeRow(20, 50_000)] },
    { name: 'exact-10s-boundary', now: 100_000, bad: [makeRow(21, 90_000)] },
    { name: 'null-timestamp', now: 100_000, bad: [makeRow(22, null)] },
    { name: 'already-cdp', now: 100_000, bad: [makeRow(23, 99_500, { port: 9346 })] },
    { name: 'wrong-executable', now: 100_000, bad: [makeRow(24, 99_500, { executablePath: 'D:\\Other\\DoubaoWork.exe' })] },
    { name: 'multiple-mains', now: 100_000, bad: [makeRow(25, 99_500), makeRow(26, 99_600)] },
    { name: 'older-preexisting', now: 100_000, bad: [makeRow(27, 94_000)] },
  ];

  for (const item of cases) {
    let now = item.now;
    const fresh = makeRow(10, now - 1_000);
    const snaps = [[fresh], item.bad, [], []];
    const killed = [];
    let launched = 0;
    const res = await repairDesktopProcess(dwSpec, fresh, undefined, {
      listProcesses: async () => snaps.shift() ?? [],
      terminate: async (row) => { killed.push(row.pid); return true; },
      forceTerminate: async (row) => { killed.push(-row.pid); return true; },
      pickPort: async () => 9346,
      launch: async () => { launched += 1; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed', item.name);
    assert.deepEqual(killed, [10], `${item.name} must never terminate replacement`);
    assert.equal(launched, 0, `${item.name} must not relaunch`);
  }
});

test('A02: repair honors spec.restartDelayMs with fake clock and rechecks processes after delay', async () => {
  const dwSpec = {
    ...spec,
    kind: 'doubaowork',
    displayName: '豆包工作',
    processName: 'DoubaoWork.exe',
    executableCandidates: ['C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe'],
    defaultPort: 9346,
    restartDelayMs: 1_200,
  };
  let now = 100_000;
  const fresh = {
    pid: 10,
    name: 'DoubaoWork.exe',
    executablePath: 'C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe',
    commandLine: '"C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe"',
    port: null,
    createdAtMs: now - 500,
  };
  const snaps = [[fresh], [], [], []];
  const sleeps = [];
  let launchedAt = null;
  const res = await repairDesktopProcess(dwSpec, fresh, undefined, {
    listProcesses: async () => snaps.shift() ?? [],
    terminate: async () => true,
    forceTerminate: async () => true,
    pickPort: async () => 9346,
    launch: async () => { launchedAt = now; },
    waitForCdp: async () => null,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    now: () => now,
    exists: () => true,
  });
  assert.equal(res, 'launched');
  assert.deepEqual(sleeps, [100, 1_200]);
  assert.equal(launchedAt, 101_300);

  // If a CDP-enabled process appears during restartDelayMs, abort relaunch.
  let now2 = 200_000;
  const fresh2 = { ...fresh, pid: 11, createdAtMs: now2 - 500 };
  const cdpRow = { ...fresh, pid: 12, port: 9346, createdAtMs: now2 + 500 };
  const snaps2 = [[fresh2], [], [], [cdpRow]];
  let launched2 = 0;
  const res2 = await repairDesktopProcess(dwSpec, fresh2, undefined, {
    listProcesses: async () => snaps2.shift() ?? [],
    terminate: async () => true,
    forceTerminate: async () => true,
    pickPort: async () => 9346,
    launch: async () => { launched2 += 1; },
    waitForCdp: async () => null,
    sleep: async (ms) => { now2 += ms; },
    now: () => now2,
    exists: () => true,
  });
  assert.equal(res2, 'failed');
  assert.equal(launched2, 0);
});

test('A02: 4 rounds of start/replacement/transient-empty-snapshot trigger at most 1 repair; delayed callback and normal reopen work', async () => {
  let now = 10_000;
  const dwSpec = {
    ...spec,
    kind: 'doubaowork',
    displayName: '豆包工作',
    processName: 'DoubaoWork.exe',
    executableCandidates: ['C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe'],
    defaultPort: 9346,
    repairSuppressionMs: 0,
    restartDelayMs: 1_200,
  };
  const makeRow = (pid, createdAtMs, port = null) => ({
    pid,
    name: 'DoubaoWork.exe',
    executablePath: 'C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe',
    commandLine: '"C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe"',
    port,
    createdAtMs,
  });

  const controlsByAttempt = [];
  let repairs = 0;
  const pipeline = createStartupRepairPipeline(dwSpec, undefined, {
    now: () => now,
    repair: async (_row, context, controls) => {
      repairs += 1;
      controlsByAttempt.push({ token: context.attemptToken, controls });
      return 'launched';
    },
  });

  // 4 consecutive rounds of launcher dropping CDP + transient empty snapshot: at most 1 repair!
  for (let i = 0; i < 4; i += 1) {
    await pipeline([makeRow(100 + i * 2, now)]);
    now += 100;
    await pipeline([makeRow(101 + i * 2, now)]);
    now += 100;
    await pipeline([]);
    now += 100;
  }
  assert.equal(repairs, 1);

  // Verification timeout callback must not unlock another repair on the active blind replacement.
  assert.equal(controlsByAttempt[0].controls.markVerificationFailed(), true);
  now += 100;
  await pipeline([makeRow(199, now)]);
  assert.equal(repairs, 1);

  // User genuinely closes the app (>= 2 consecutive empty snapshots across >= 2000ms) and reopens it.
  await pipeline([]);
  now += 500;
  await pipeline([]);
  now += 1_600;
  await pipeline([]);
  now += 100;
  await pipeline([makeRow(200, now)]);
  assert.equal(repairs, 2);

  // Delayed/stale async verification from attempt #1 must NOT clear attempt #2's active chain.
  assert.equal(controlsByAttempt[0].controls.markVerified(), false);
  now += 100;
  await pipeline([makeRow(201, now)]);
  assert.equal(repairs, 2);
});

test('A02 rework: overlapping second main process aborts without killing it, and post-delay replacement recomputes full restartDelayMs', async () => {
  const dwSpec = {
    ...spec,
    kind: 'doubaowork',
    displayName: '豆包工作',
    processName: 'DoubaoWork.exe',
    executableCandidates: ['C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe'],
    defaultPort: 9346,
    restartDelayMs: 1_200,
  };
  const makeRow = (pid, createdAtMs, overrides = {}) => ({
    pid,
    name: 'DoubaoWork.exe',
    executablePath: 'C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe',
    commandLine: '"C:\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe"',
    port: null,
    createdAtMs,
    ...overrides,
  });

  // Counterexample 1: PID 10 is still running when a new PID 11 appears with the same executable and no port.
  // Origin is ambiguous (could be user opening a second instance) -> abort immediately without killing PID 11.
  let now1 = 100_000;
  const p10 = makeRow(10, now1 - 500);
  const p11 = makeRow(11, now1 - 100);
  const snaps1 = [[p10], [p10, p11], [], []];
  const killed1 = [];
  let launched1 = 0;
  const res1 = await repairDesktopProcess(dwSpec, p10, undefined, {
    listProcesses: async () => snaps1.shift() ?? [],
    terminate: async (row) => { killed1.push(row.pid); return true; },
    forceTerminate: async (row) => { killed1.push(-row.pid); return true; },
    pickPort: async () => 9346,
    launch: async () => { launched1 += 1; },
    waitForCdp: async () => null,
    sleep: async (ms) => { now1 += ms; },
    now: () => now1,
    exists: () => true,
  });
  assert.equal(res1, 'failed');
  assert.deepEqual(killed1, [10]);
  assert.equal(launched1, 0);

  // Counterexample 2: PID 10 exits (2 empty snapshots -> 1200ms delay), then post-delay recheck finds sole fresh PID 11.
  // Stopping PID 11 MUST reset delayApplied and wait a FULL 1200ms after PID 11 exits before relaunching!
  let now2 = 100_000;
  const orig = makeRow(10, now2 - 500);
  const postDelayReplacement = makeRow(11, 101_200);
  const snaps2 = [
    [orig],                 // initial validation
    [],                     // empty #1 (t=100_000) -> sleep 100
    [],                     // empty #2 (t=100_100) -> sleep 1200
    [postDelayReplacement], // afterDelay #1 (t=101_300) -> accept PID 11, reset delayApplied
    [],                     // after terminate(11) empty #1 (t=101_300) -> sleep 100
    [],                     // empty #2 (t=101_400) -> sleep 1200 AGAIN!
    [],                     // afterDelay #2 (t=102_600) -> confirmed empty -> launch at 102_600!
  ];
  const killed2 = [];
  const sleeps2 = [];
  let launchedAt2 = null;
  const res2 = await repairDesktopProcess(dwSpec, orig, undefined, {
    listProcesses: async () => snaps2.shift() ?? [],
    terminate: async (row) => { killed2.push({ pid: row.pid, at: now2 }); return true; },
    forceTerminate: async (row) => { killed2.push({ pid: -row.pid, at: now2 }); return true; },
    pickPort: async () => 9346,
    launch: async () => { launchedAt2 = now2; },
    waitForCdp: async () => null,
    sleep: async (ms) => { sleeps2.push(ms); now2 += ms; },
    now: () => now2,
    exists: () => true,
  });
  assert.equal(res2, 'launched');
  assert.deepEqual(killed2, [{ pid: 10, at: 100_000 }, { pid: 11, at: 101_300 }]);
  assert.deepEqual(sleeps2, [100, 1_200, 100, 1_200]);
  assert.equal(launchedAt2, 102_600);
  assert.ok(launchedAt2 - killed2[1].at >= 1_200, 'must wait full restartDelayMs after last generation exits');

  // Bounded generations: endless post-delay replacements abort after MAX_REPAIR_REPLACEMENT_GENERATIONS (3).
  let now3 = 200_000;
  let nextPid = 20;
  const startRow = makeRow(nextPid++, now3 - 200);
  let calls3 = 0;
  const killed3 = [];
  let launched3 = 0;
  const res3 = await repairDesktopProcess(dwSpec, startRow, undefined, {
    listProcesses: async () => {
      calls3 += 1;
      if (calls3 === 1) return [startRow];
      // Every afterDelay call spawns another fresh replacement.
      if (calls3 % 3 === 1) return [makeRow(nextPid++, now3 - 50)];
      return [];
    },
    terminate: async (row) => { killed3.push(row.pid); return true; },
    forceTerminate: async () => true,
    pickPort: async () => 9346,
    launch: async () => { launched3 += 1; },
    waitForCdp: async () => null,
    sleep: async (ms) => { now3 += ms; },
    now: () => now3,
    exists: () => true,
  });
  assert.equal(res3, 'failed');
  assert.equal(killed3.length, 3);
  assert.equal(launched3, 0);
});
