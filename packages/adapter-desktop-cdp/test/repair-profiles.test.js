import assert from 'node:assert/strict';
import test from 'node:test';
import { repairDesktopProcess } from '../dist/index.js';
import { extractDesktopProfileIdentity } from '../dist/startup-repair.js';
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

test('A02 v5n: rejects earlier same-profile, newer different-profile (quotes/spaces/separate flags), and enforces total budget across slow sleep/list/terminate', async () => {
  const dwSpec = {
    ...spec,
    kind: 'doubaowork',
    displayName: '豆包工作',
    processName: 'DoubaoWork.exe',
    executableCandidates: ['C:\\Apps\\DoubaoWork.exe'],
    defaultPort: 9346,
    restartDelayMs: 1_200,
  };
  const exe = 'C:\\Apps\\DoubaoWork.exe';
  const makeRow = (pid, createdAtMs, extra = '') => ({
    pid,
    name: 'DoubaoWork.exe',
    executablePath: exe,
    commandLine: `"${exe}"${extra}`,
    port: null,
    createdAtMs,
  });

  // 1. Codex exact counterexample: earlier (98700 < 99500) AND --user-data-dir=OtherProfile -> must NOT stop 11 or relaunch.
  {
    let now = 100_000;
    const p10 = makeRow(10, 99_500);
    const p11 = makeRow(11, 98_700, ' --user-data-dir=OtherProfile');
    const snaps = [[p10], [p11], [], []];
    const kills = [];
    let launched = 0;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => snaps.shift() ?? [],
      terminate: async (r) => { kills.push(r.pid); return true; },
      forceTerminate: async (r) => { kills.push(-r.pid); return true; },
      pickPort: async () => 9346,
      launch: async () => { launched += 1; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed');
    assert.deepEqual(kills, [10]);
    assert.equal(launched, 0);
  }

  // 2. Earlier timestamp (99499 < 99500) with IDENTICAL profile -> must STILL reject (no 1000ms backwards skew!).
  {
    let now = 100_000;
    const p10 = makeRow(10, 99_500);
    const p11 = makeRow(11, 99_499);
    const snaps = [[p10], [p11], [], []];
    const kills = [];
    let launched = 0;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => snaps.shift() ?? [],
      terminate: async (r) => { kills.push(r.pid); return true; },
      forceTerminate: async (r) => { kills.push(-r.pid); return true; },
      pickPort: async () => 9346,
      launch: async () => { launched += 1; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed');
    assert.deepEqual(kills, [10]);
    assert.equal(launched, 0);
  }

  // 3. Newer timestamp (99900 > 99500) with DIFFERENT profile / user-data-dir (quoted, spaced, separate flags, unclosed quote) -> must REJECT.
  const mismatchPairs = [
    ['default vs =OtherProfile', '', ' --user-data-dir=OtherProfile'],
    ['quoted spaced dir mismatch', ' --user-data-dir="C:\\My Profiles\\Work A"', ' --user-data-dir="C:\\My Profiles\\Work B"'],
    ['separate flag mismatch', ' --user-data-dir "C:\\My Profiles\\Work A"', ' --user-data-dir "C:\\My Profiles\\Work B"'],
    ['profile-directory mismatch', ' --profile-directory="Profile 1"', ' --profile-directory "Profile 2"'],
    ['malformed unclosed quote', '', ' --user-data-dir="C:\\Broken'],
    ['dangling profile flag', '', ' --user-data-dir'],
  ];
  for (const [label, origExtra, candExtra] of mismatchPairs) {
    let now = 100_000;
    const p10 = makeRow(10, 99_500, origExtra);
    const p11 = makeRow(11, 99_900, candExtra);
    const snaps = [[p10], [p11], [], []];
    const kills = [];
    let launched = 0;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => snaps.shift() ?? [],
      terminate: async (r) => { kills.push(r.pid); return true; },
      forceTerminate: async (r) => { kills.push(-r.pid); return true; },
      pickPort: async () => 9346,
      launch: async () => { launched += 1; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed', label);
    assert.deepEqual(kills, [10], `${label} must not kill 11`);
    assert.equal(launched, 0, `${label} must not launch`);
  }

  // 4. Legitimate same-profile handoff (different quoting/slash style, same profile + newer timestamp) -> ACCEPTED and launched at 102600!
  {
    let now = 100_000;
    const p10 = makeRow(10, 99_500, ' --user-data-dir="C:\\Work Space\\Profile 1\\" --profile-directory="Default"');
    const p11 = makeRow(11, 101_200, " --user-data-dir 'c:/work space/profile 1' --profile-directory default");
    const snaps = [[p10], [], [], [p11], [], [], []];
    const kills = [];
    let launchedAt = null;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => snaps.shift() ?? [],
      terminate: async (r) => { kills.push(r.pid); return true; },
      forceTerminate: async (r) => { kills.push(-r.pid); return true; },
      pickPort: async () => 9346,
      launch: async () => { launchedAt = now; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'launched');
    assert.deepEqual(kills, [10, 11]);
    assert.equal(launchedAt, 102_600);
  }

  // 5. Slow sleep overshoot past total deadline (111200 -> 113300) -> MUST NOT launch!
  {
    let now = 100_000;
    const p10 = makeRow(10, 99_500);
    const snaps = [[p10], [], [], []];
    const kills = [];
    let launchAt = null;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => snaps.shift() ?? [],
      terminate: async (r) => { kills.push(r.pid); return true; },
      forceTerminate: async (r) => { kills.push(-r.pid); return true; },
      pickPort: async () => 9346,
      launch: async () => { launchAt = now; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms + (ms === 1_200 ? 12_000 : 0); },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed');
    assert.deepEqual(kills, [10]);
    assert.equal(launchAt, null);
  }

  // 6. Slow listProcesses overshoot after restartDelayMs -> MUST NOT launch!
  {
    let now = 100_000;
    const p10 = makeRow(10, 99_500);
    const snaps = [[p10], [], [], []];
    let listCalls = 0;
    let launched = 0;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => {
        listCalls += 1;
        if (listCalls === 4) now += 12_000; // post-delay recheck stalls past deadline
        return snaps.shift() ?? [];
      },
      terminate: async () => true,
      forceTerminate: async () => true,
      pickPort: async () => 9346,
      launch: async () => { launched += 1; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed');
    assert.equal(launched, 0);
  }

  // 7. Slow terminate overshoot past deadline -> MUST NOT launch or force-kill!
  {
    let now = 100_000;
    const p10 = makeRow(10, 99_500);
    let forceKills = 0;
    let launched = 0;
    const res = await repairDesktopProcess(dwSpec, p10, undefined, {
      listProcesses: async () => [p10],
      terminate: async () => { now += 15_000; return true; },
      forceTerminate: async () => { forceKills += 1; return true; },
      pickPort: async () => 9346,
      launch: async () => { launched += 1; },
      waitForCdp: async () => null,
      sleep: async (ms) => { now += ms; },
      now: () => now,
      exists: () => true,
    });
    assert.equal(res, 'failed');
    assert.equal(forceKills, 0);
    assert.equal(launched, 0);
  }

  // 8. Unpaired leading single quote with internal apostrophe must never collide with plain path.
  {
    const plain = extractDesktopProfileIdentity(`"${exe}" --user-data-dir=D:\\Teams\\Alices`, exe, true);
    const weird = extractDesktopProfileIdentity(`"${exe}" --user-data-dir='D:\\Team's\\Alices`, exe, true);
    assert.equal(plain.valid, true);
    assert.ok(!weird.valid || weird.userDataDir !== plain.userDataDir);
    const paired = extractDesktopProfileIdentity(`"${exe}" --user-data-dir='D:\\Teams\\Alices'`, exe, true);
    assert.equal(paired.valid, true);
    assert.equal(paired.userDataDir, plain.userDataDir);
  }
});
