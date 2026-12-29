import assert from 'node:assert/strict';
import test from 'node:test';
import { repairDesktopProcess } from '../dist/startup-repair.js';

test('the host can decline a late repair using the observed executable', async () => {
  const file = '/opt/editor/current';
  const row = { pid: 15, name: 'editor', executablePath: file, commandLine: file, port: null, createdAtMs: 100 };
  const calls = [];
  const spec = { displayName: 'editor', processName: 'editor', defaultPort: 9341,
    executableCandidates: ['/opt/editor/other', file],
    canRepairExecutable: observed => { calls.push(observed); return false; } };
  const result = await repairDesktopProcess(spec, row, undefined, {
    now: () => 101, exists: () => true, executableIdentity: () => 'image',
    listProcesses: async () => [row], pickPort: async () => 9341,
    terminate: async () => assert.fail('unexpected stop'),
    forceTerminate: async () => assert.fail('unexpected forced stop'),
    launch: async () => assert.fail('unexpected launch'),
  });
  assert.equal(result, 'deferred');
  assert.deepEqual(calls, [file]);
});
