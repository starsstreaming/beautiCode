import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import {
  DesktopStartupRepairController,
  DesktopStartupSnapshotTracker,
  assertLoopbackDebuggerUrl,
  buildDesktopBackgroundInjection,
  buildDesktopLaunchCommand,
  classifyDesktopStartupProcess,
  createStartupRepairPipeline,
  isDesktopMainProcess,
  parseRemoteDebuggingFlags,
  probeDesktopCdp,
  readBoundedJson,
  repairDesktopProcess,
  selectDesktopMainProcesses,
  startDesktopStartupRepairMonitor,
  waitForDesktopCdp,
} from '../dist/index.js';
import { extractDesktopProfileIdentity } from '../dist/startup-repair.js';

test('CDP streaming cap cancels a response without Content-Length before buffering all bytes', async (t) => {
  const chunkBytes = 64 * 1024;
  let pulled = 0;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (pulled === 128) { controller.close(); return; }
      pulled++;
      controller.enqueue(new Uint8Array(chunkBytes).fill(32));
    },
    cancel() { cancelled = true; },
  }));
  t.mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(readBoundedJson('http://127.0.0.1:1/test', { maxBytes: 1024 * 1024 }), /safety limit/);
  assert.equal(cancelled, true);
  assert.ok(pulled < 128, 'must stop before pulling the whole 8 MiB response');
  assert.equal(response.body.locked, false);
});

test('CDP streaming cap accepts a multi-chunk JSON response exactly at the cap', async (t) => {
  const bytes = new TextEncoder().encode('{"text":"背景"}');
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }));
  t.mock.method(globalThis, 'fetch', async () => response);
  assert.deepEqual(await readBoundedJson('http://127.0.0.1:1/test', { maxBytes: bytes.length }), { text: '背景' });
  assert.equal(response.body.locked, false);
});

test('CDP rejects declared oversize bodies, invalid JSON and missing bodies', async (t) => {
  for (const [response, pattern] of [
    [new Response('{}', { headers: { 'content-length': '99999' } }), /safety limit/],
    [new Response('not JSON'), /JSON|Unexpected token/],
    [new Response(null), /readable body/],
    [new Response('{}', { status: 503 }), /CDP HTTP 503/],
  ]) {
    t.mock.method(globalThis, 'fetch', async () => response);
    await assert.rejects(readBoundedJson('http://127.0.0.1:1/test', { maxBytes: 32 }), pattern);
    assert.ok(!response.body?.locked);
    t.mock.restoreAll();
  }
});

test('CDP timeout remains active while a response body is stalled', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await assert.rejects(readBoundedJson(`http://127.0.0.1:${server.address().port}`, { timeoutMs: 150 }),
    (error) => error.name === 'TimeoutError' || error.name === 'AbortError');
});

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

test('controlled launch appends loopback flags after original icon arguments', () => {
  assert.deepEqual(
    buildDesktopLaunchCommand('D:\\Doubao\\app\\Doubao.exe', 9342, '--start_time=123').args,
    ['--start_time=123', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9342'],
  );
});

test('controlled launch drops shell syntax while preserving safe startup flags', () => {
  assert.deepEqual(
    buildDesktopLaunchCommand('D:\\Doubao\\app\\Doubao.exe', 9342, '--start_time=123; Get-Process').args,
    ['--start_time=123', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9342'],
  );
});

test('the Windows monitor uses one persistent CIM snapshot loop', () => {
  // This is the red-capable seam for the real monitor: one long-lived
  // PowerShell process, direct CIM enumeration, and a bounded cadence.
  const source = fs.readFileSync(
    new URL('../src/launch.ts', import.meta.url), 'utf8',
  );
  assert.match(source, /Get-CimInstance Win32_Process -Filter/);
  assert.doesNotMatch(source, /Get-Process -Name/);
  assert.match(source, /Start-Sleep -Milliseconds 500/);
  assert.match(source, /snapshot=\$true;rows=\$rows/);
  assert.doesNotMatch(source, /\$seen=\@\{\}/);
});

test('main-process matching is exact and excludes child processes', () => {
  assert.equal(isDesktopMainProcess(spec, rowCmd(), 'Cursor.exe', 'C:\\Apps\\Cursor\\Cursor.exe', 'win32'), true);
  assert.equal(isDesktopMainProcess(spec, `${rowCmd()} --type=renderer`, 'Cursor.exe', 'C:\\Apps\\Cursor\\Cursor.exe', 'win32'), false);
  assert.equal(isDesktopMainProcess(spec, `${rowCmd()} --type renderer`, 'Cursor.exe', 'C:\\Apps\\Cursor\\Cursor.exe', 'win32'), false);
  assert.equal(isDesktopMainProcess(spec, rowCmd(), 'Cursor.exe', 'D:\\Cursor\\Cursor.exe', 'win32'), false);
  assert.equal(isDesktopMainProcess(spec, rowCmd(), 'powershell.exe', 'C:\\Apps\\Cursor\\Cursor.exe', 'win32'), false);
  assert.equal(isDesktopMainProcess(spec, rowCmd(), 'Cursor.exe', 'C:\\Apps\\Cursor\\Cursor.exe', 'linux'), false);
});

test('same-image descendants without --type are not treated as another main process', () => {
  const exe = 'C:\\Apps\\Cursor\\Cursor.exe';
  const rows = [
    { pid: 100, parentPid: 50, name: 'Cursor.exe', exe, cmd: `"${exe}" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9341`, created: 1000 },
    { pid: 101, parentPid: 100, name: 'Cursor.exe', exe, cmd: `"${exe}" --type=utility`, created: 1001 },
    { pid: 102, parentPid: 101, name: 'Cursor.exe', exe, cmd: `"${exe}" --dns-result-order=ipv4first`, created: 1002 },
  ];
  assert.deepEqual(selectDesktopMainProcesses(spec, rows, 'win32').map((row) => row.pid), [100]);
});

function rowCmd() { return '"C:\\Apps\\Cursor\\Cursor.exe"'; }

test('debug flags reject non-loopback binds and WebSockets reject wrong ports', () => {
  assert.equal(parseRemoteDebuggingFlags('x --remote-debugging-port=9341 --remote-debugging-address=127.0.0.1').safe, true);
  assert.equal(parseRemoteDebuggingFlags('x --remote-debugging-port=9341 --remote-debugging-address=0.0.0.0').safe, false);
  assert.throws(() => assertLoopbackDebuggerUrl('ws://192.168.1.2:9341/devtools/page/1', 9341));
  assert.throws(() => assertLoopbackDebuggerUrl('ws://127.0.0.1:9999/devtools/page/1', 9341));
});

test('probe accepts only the exact host target, not Codex, WorkBuddy, or a web page', async () => {
  let targets = [];
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/json/version') res.end(JSON.stringify({ Browser: 'Chrome/test' }));
    else res.end(JSON.stringify(targets));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const page = (url) => ({ id: '1', type: 'page', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` });
  try {
    for (const url of ['https://example.com/', 'file:///WorkBuddy/renderer.html', 'http://localhost:5173/codex']) {
      targets = [page(url)];
      assert.equal(await probeDesktopCdp(spec, port), null);
    }
    targets = [page(spec.targetUrl)];
    assert.equal((await probeDesktopCdp(spec, port)).target.url, spec.targetUrl);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('probe rejects an oversized CDP response before parsing it', async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-length', '1000001'); res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { assert.equal(await probeDesktopCdp(spec, server.address().port), null); }
  finally { await new Promise((resolve) => server.close(resolve)); }
});

test('desktop target polling uses a 150ms fake-clock cadence after a 220ms probe', async () => {
  let now = 0;
  let calls = 0;
  const sleeps = [];
  const target = {
    id: '1', type: 'page', url: spec.targetUrl,
    webSocketDebuggerUrl: 'ws://127.0.0.1:9341/devtools/page/1',
  };
  const found = await waitForDesktopCdp(spec, [9341], 1_000, {
    now: () => now,
    discover: async () => {
      calls += 1;
      if (calls === 1) { now += 220; return null; }
      return now >= 220
        ? { port: 9341, browserUrl: 'http://127.0.0.1:9341', browser: 'Chrome/fake', target }
        : null;
    },
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
  });
  assert.equal(found?.target.url, spec.targetUrl);
  assert.deepEqual(sleeps, [150]);
  assert.equal(now, 370);
});

test('settings mode stays off unless a host asks for it, and opaque plates are the default', () => {
  const source = buildDesktopBackgroundInjection(spec);
  assert.match(source, /settingsMode/);
  assert.match(source, /data-bc-readable-surfaces="false"/);
  assert.match(source, /s\.readable!==false/);
  // Turning "opaque panels" off must not rewrite the user's transparency. The
  // settings panel needs the alpha row, otherwise the remaining plate cannot be
  // removed and the wallpaper stays hidden behind a white sheet.
  assert.doesNotMatch(source, /PERSIST\.alpha=18/);
  assert.match(source, /row\(CFG\.strings\.dim,dim,null,'dim'\),alphaRow/);
  assert.match(source, /bc-desktop-glyph/);
  assert.doesNotMatch(source, /"settings":/);
  assert.doesNotMatch(source, /"surfaceBaseVariable":/);
});

test('desktop renderer scopes host surfaces to active media and uses shared defaults', () => {
  const source = buildDesktopBackgroundInjection(spec);
  assert.match(source, /DESKTOP_DEFAULT_DIM|dim:49/);
  assert.match(source, /blur:0/);
  assert.match(source, /alpha:100/);
  assert.match(source, /html\[data-bc-active="true"\]/);
  assert.match(source, /scope\(selectors\)/);
  assert.match(source, /"popupTopInset":44/);
  assert.match(source, /maxHeight/);
  assert.match(source, /safeTop/);
  assert.doesNotMatch(source, /html,body\{background:transparent!important\}/);
});

test('desktop renderer has an explicit host theme contract and idempotent live refresh', () => {
  const source = buildDesktopBackgroundInjection(spec);
  assert.match(source, /"highContrastClassTokens":\["cursor-high-contrast","hc-black"\]/);
  assert.match(source, /"darkClassTokens":\["cursor-dark","vs-dark"\]/);
  assert.match(source, /"lightClassTokens":\["cursor-light"\]/);
  assert.match(source, /data-bc-theme/);
  assert.match(source, /MutationObserver/);
  assert.match(source, /prefers-color-scheme: dark/);
  assert.match(source, /themeObserver\.disconnect/);
  assert.match(source, /lastTheme/);
  assert.match(source, /data-bc-theme="high-contrast"/);
  assert.match(source, /--bc-panel-bg/);
  assert.match(source, /--bc-panel-border/);
  assert.match(source, /--bc-panel-text/);
  assert.match(source, /data-bc-active="true"/);
});

test('light hosts read off the veil, and blur never moves the media', () => {
  const source = buildDesktopBackgroundInjection(spec);
  // Same call as the Codex adapter: the light veil carries the contrast, so the
  // reading surfaces carry no floor (that 82% plate stacked with the veil and hid
  // the wallpaper). High contrast still floors at 100%.
  assert.match(source, /html\[data-bc-theme="light"\]\{--bc-surface-base:#fff;--bc-scrim-val:\.48;--bc-reading-min:0%/);
  assert.match(source, /max\(var\(--bc-reading-min,0%\),var\(--bc-surface-alpha-pct\)\)/);
  assert.match(source, /html\[data-bc-theme\^="high-contrast"\]\{--bc-reading-min:100%\}/);
  // The media keeps its exact box (an inflated box shifted the picture and left
  // a bare strip on the right) and blur stays behind an opt-in attribute.
  assert.match(source, /\.bc-media\{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none\}/);
  assert.match(source, /html\[data-bc-blur-user\] #beauticode-bg-stage \.bc-media\{filter:blur\(var\(--bc-bg-blur\)\)\}/);
  assert.doesNotMatch(source, /inset:-12px/);
  assert.doesNotMatch(source, /calc\(100% \+ 24px\)/);
  assert.match(source, /setAttribute\('data-bc-blur-user'/);
  assert.match(source, /removeAttribute\('data-bc-blur-user'\)/);
});

test('import prefills the file stem, and video frames stay opt-in', () => {
  const source = buildDesktopBackgroundInjection(spec);
  assert.match(source, /function themeStem/);
  assert.match(source, /meta\.suggestedName\|\|themeStem\(file\.name\)/);
  assert.match(source, /"videoFrame":false/);
  assert.match(source, /var framed=kind==='video'&&CFG\.videoFrame/);
  assert.match(source, /\.bc-desktop-dialog \*\{pointer-events:auto\}/);
});

test('desktop runners fail closed on stale identities and preserve video skin types', () => {  const source = fs.readFileSync(new URL('../../../scripts/desktop-cdp-runner.mjs', import.meta.url), 'utf8');
  assert.match(source, /assertStableMedia\(resolved, checked\.identity\)/);
  assert.match(source, /downloadApprovedAsset\(item, item\.type/);
  assert.match(source, /document\.createElement\('img'\)/);
  assert.match(source, /downloadApprovedAsset\(skin, 'image'/);
});

test('desktop injection enforces the 200-theme list cap on save without throwing syntax errors', () => {
  const source = buildDesktopBackgroundInjection(spec);
  assert.match(source, /!found&&PERSIST\.themes\.length<200/);
  assert.doesNotThrow(() => new Function(source));
});

test('desktop runner preserves oversized, >200-theme, or corrupt state.json instead of overwriting it', async (t) => {
  const crypto = await import('node:crypto');
  const os = await import('node:os');
  const path = await import('node:path');
  const vm = await import('node:vm');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-desktop-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const source = fs.readFileSync(new URL('../../../scripts/desktop-cdp-runner.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function parsePersistState('), source.indexOf('function openWs('));
  const save = vm.runInNewContext(code + '\nwritePersistState', { fs, crypto, Buffer });
  const themes = Array.from({ length: 201 }, (_, i) => ({ id: 'id-' + i, name: '主题', path: i + '.png', type: 'image' }));
  const next = JSON.stringify({ themes: themes.slice(0, 200), activeThemeId: null });
  for (const raw of [
    JSON.stringify({ themes, activeThemeId: 'id-200' }),
    JSON.stringify({ themes: [], extra: '字'.repeat(90000) }),
    '{"themes":',
    JSON.stringify({ themes: {} }),
  ]) {
    fs.writeFileSync(file, raw);
    assert.throws(() => save(file, next), (err) => err?.code === 'BEAUTICODE_STATE_PRESERVED');
    assert.equal(fs.readFileSync(file, 'utf8'), raw, 'original state.json must remain byte-identical');
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
  }
  fs.writeFileSync(file, next);
  save(file, JSON.stringify({ ...JSON.parse(next), activeThemeId: 'id-199' }));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).activeThemeId, 'id-199');
  assert.deepEqual(fs.readdirSync(root), ['state.json']);
});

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

test('closing the monitor while enumeration is pending starts no new restart transaction', async () => {
  const abort = new AbortController();
  const row = processRow(10_000);
  const actions = [];
  let clock = 10_005, calls = 0;
  const result = await repairDesktopProcess(spec, row, undefined, {
    signal: abort.signal,
    listProcesses: async () => { if (++calls === 1) { abort.abort(); return [row]; } return []; },
    exists: () => true, now: () => clock, sleep: async (ms) => { clock += ms; },
    pickPort: async () => 9341,
    terminate: async () => { actions.push('terminate'); return true; },
    forceTerminate: async () => { actions.push('force'); return true; },
    launch: async () => { actions.push('launch'); },
    waitForCdp: async () => null,
  });
  assert.deepEqual(actions, []);
  assert.equal(result, 'deferred');
});

test('shutdown drops a queued snapshot before dispatching the next repair', async () => {
  const abort = new AbortController();
  const calls = [];
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const pipeline = createStartupRepairPipeline(spec, undefined, {
    signal: abort.signal, now: () => 10_005,
    repair: async (row) => { calls.push(row.pid); entered(); await wait; return 'verified'; },
  });
  const active = pipeline([processRow(10_000)]);
  await started;
  const queued = pipeline([withPid(processRow(10_005), 43)]);
  abort.abort();
  release();
  await Promise.all([active, queued]);
  assert.deepEqual(calls, [42]);
});

test('shutdown after the first termination still restores the original client', async () => {
  const abort = new AbortController();
  const row = processRow(10_000);
  const actions = [];
  let clock = 10_005, calls = 0;
  const result = await repairDesktopProcess(spec, row, undefined, {
    signal: abort.signal,
    listProcesses: async () => ++calls === 1 ? [row] : [],
    exists: () => true, now: () => clock, sleep: async (ms) => { clock += ms; },
    pickPort: async () => 9341,
    terminate: async () => { actions.push('terminate'); abort.abort(); return true; },
    forceTerminate: async () => { throw new Error('no force needed'); },
    launch: async () => { actions.push('launch'); }, waitForCdp: async () => null,
  });
  assert.deepEqual(actions, ['terminate','launch']);
  assert.equal(result, 'launched');
});

test('controlled launch actually delivers the selected profile to a Linux child', {skip: process.platform !== 'linux'}, async (t) => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {launchDesktopWithCdp} = await import('../dist/launch.js');
  const home = await mkdtemp(join(tmpdir(), 'bc-profile-cli-'));
  t.after(() => rm(home, {force:true, recursive:true}));
  const app = join(home, 'fixture.cjs'), record = join(home, 'receipt.json');
  await writeFile(app, "#!/usr/bin/env node\nrequire('node:fs').writeFileSync(" + JSON.stringify(record) + ",JSON.stringify(process.argv.slice(2)));", {mode:0o700});
  await launchDesktopWithCdp(app, 9341, '--user-data-dir "/tmp/Team Space" --profile-directory="Profile 2" --data-dir=/tmp/数据');
  let args;
  for (let n=0; n<200; n++) {
    try {args = JSON.parse(await readFile(record, 'utf8')); break;} catch {await new Promise(r => setTimeout(r,10));}
  }
  assert.deepEqual(args, ['--user-data-dir=/tmp/Team Space', '--profile-directory=Profile 2', '--data-dir=/tmp/数据', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9341']);
});

test('separate profile flags preserve spaces, Unicode and apostrophes as logical argv', () => {
  const exe = 'C:\\Apps\\Cursor.exe';
  const args = '--user-data-dir "D:\\Team Space\\小李" --profile-directory "Alice\'s Work" --remote-debugging-port=9010';
  const result = buildDesktopLaunchCommand(exe, 9341, args);
  assert.deepEqual(result.args, [
    '--user-data-dir=D:\\Team Space\\小李', "--profile-directory=Alice's Work",
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9341',
  ]);
  assert.throws(() => buildDesktopLaunchCommand(exe, 9341, '--profile-directory --flag'));
  assert.throws(() => buildDesktopLaunchCommand(exe, 9341, '--user-data-dir "broken'));
});
