import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHealthRunner } from '../src/health.mjs';

test('desktop status and aggregate health retain renderer media evidence', async () => {
  const source = await fs.readFile(new URL('../../../scripts/desktop-cdp-setup.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function readCdpStatus()');
  const end = source.indexOf("\nif (args.command === 'status')", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end)
    .replace(/const shared = await import\([^\n]+\);/, 'const shared = fixtureShared;')
    .replace(/const adapter = await import\([^\n]+\);/, 'const adapter = fixtureAdapter;')
    .replace(/const executable = !IS_LINUX && resolveRegisteredExecutable\(args\.host\);/, 'const executable = fixtureRegistered(args.host);');
  const evidence = { selected: true, unverifiable: false, media: true, mediaVisible: true, occluded: false, opaqueSelectors: [] };
  for (const host of ['cursor', 'doubao', 'doubaowork']) {
    const registered = host === 'doubaowork' ? 'D:\\豆包 工作\\DoubaoWork\\app\\DoubaoWork.exe' : null;
    const shared = {
      listDesktopProcesses: async () => [{ createdAtMs: 123 }],
      inspectDesktopUiHealth: async spec => {
        assert.equal(spec.kind, host);
        if (registered) assert.equal(spec.executableCandidates[0], registered);
        return { cdp: 'connected', port: 9341, state: 'presentation-unverified', anchor: true, anchorTextMatches: true, entry: true, style: true, stage: true, ...evidence };
      },
    };
    const status = await new Function('fixtureShared', 'fixtureAdapter', 'fixtureRegistered', 'IS_LINUX', 'path', 'REPO', 'args', `${body}\nreturn readCdpStatus();`)(
      shared, { CURSOR_CDP_SPEC: { kind: 'cursor' }, DOUBAO_CDP_SPEC: { kind: 'doubao' }, DOUBAOWORK_CDP_SPEC: { kind: 'doubaowork', executableCandidates: [] } },
      () => registered, false, path, '.', { host });
    for (const [key, value] of Object.entries(evidence)) assert.deepEqual(status[key], value, `${host} status ${key}`);
    const runner = createHealthRunner({ hosts: [host], defaultOptions: value => value, getHostStatus: () => ({ installed: true }) });
    const health = await runner.runHostHealth(host, { platform: 'win32', runtimeRoot: '.', spawnSync: () => ({ status: 0, stdout: JSON.stringify({ running: true, cdp: status }) }) });
    for (const [key, value] of Object.entries(evidence)) assert.deepEqual(health[key], value, `${host} aggregate ${key}`);
    assert.equal(health.state, 'presentation-unverified');
  }
});

test('desktop status does not substitute Doubao when Doubao Work registration is absent', async () => {
  const source = await fs.readFile(new URL('../../../scripts/desktop-cdp-setup.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function readCdpStatus()');
  const end = source.indexOf("\nif (args.command === 'status')", start);
  const body = source.slice(start, end)
    .replace(/const shared = await import\([^\n]+\);/, 'const shared = fixtureShared;')
    .replace(/const adapter = await import\([^\n]+\);/, 'const adapter = fixtureAdapter;')
    .replace(/const executable = !IS_LINUX && resolveRegisteredExecutable\(args\.host\);/, 'const executable = fixtureRegistered(args.host);');
  let inspected;
  const shared = {
    listDesktopProcesses: async () => [],
    inspectDesktopUiHealth: async spec => { inspected = spec; return { cdp: 'disconnected', state: 'target-not-found' }; },
  };
  const adapter = { DOUBAOWORK_CDP_SPEC: {
    kind: 'doubaowork', executableCandidates: ['C:\\Users\\test\\AppData\\Local\\DoubaoWork\\Application\\app\\DoubaoWork.exe'],
  } };
  const status = await new Function('fixtureShared', 'fixtureAdapter', 'fixtureRegistered', 'IS_LINUX', 'path', 'REPO', 'args', `${body}\nreturn readCdpStatus();`)(
    shared, adapter, () => null, false, path, '.', { host: 'doubaowork' });
  assert.equal(status.client, 'closed');
  assert.equal(status.state, 'target-not-found');
  assert.deepEqual(inspected.executableCandidates, adapter.DOUBAOWORK_CDP_SPEC.executableCandidates);
  assert.ok(!inspected.executableCandidates.some(candidate => /(?:^|\\)Doubao\.exe$/i.test(candidate)));
});
