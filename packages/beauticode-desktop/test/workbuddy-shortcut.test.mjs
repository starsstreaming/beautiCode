import assert from 'node:assert/strict';
import test from 'node:test';
import { runQuickLaunch, quickLaunchFailureCode } from '../../../scripts/quick-launch.mjs';

const attached = {
  client: 'running', cdp: 'connected', port: 9360, state: 'presentation-unverified',
  anchor: true, entry: true, style: true, stage: true,
};
function launch(states, launched = true) {
  const calls = { launch: 0, probe: 0, delay: 0 };
  const result = runQuickLaunch('workbuddy', {
    platform: 'win32',
    ensureWorkBuddyCdp: async options => {
      assert.equal(options.restartIfBlind, false);
      calls.launch++;
      return { port: 9360, launched };
    },
    inspectWorkBuddyUiHealth: async port => {
      assert.equal(port, 9360);
      const sample = states[Math.min(calls.probe++, states.length - 1)];
      if (sample instanceof Error) throw sample;
      return sample;
    },
    pause: async () => { calls.delay++; },
  });
  return { result, calls };
}

test('a cold shortcut waits for the background entry instead of only the debugging listener', async () => {
  const { result, calls } = launch([new Error('startup'), { ...attached, entry: false }, attached]);
  assert.equal(await result, 'connected');
  assert.deepEqual(calls, { launch: 1, probe: 3, delay: 2 });
});

test('a failed workspace never returns connected, even over an injected page', async () => {
  const { result, calls } = launch([{ ...attached, state: 'host-startup-failed' }]);
  await assert.rejects(result, e => quickLaunchFailureCode(e) === 'host-startup-failed');
  assert.deepEqual(calls, { launch: 1, probe: 1, delay: 0 });
});

test('unconfirmed, ambiguous or unrelated pages stay pending without another launch', async () => {
  for (const sample of [{ ...attached, port: 9361 }, { ...attached, client: 'ambiguous' },
    { ...attached, entry: false }, { ...attached, style: false }, { ...attached, stage: false },
    { ...attached, anchor: false }, { ...attached, cdp: 'missing' }, new Error('private detail')]) {
    const { result, calls } = launch([sample]);
    assert.equal(await result, 'cdp-connected-ui-pending');
    assert.equal(calls.launch, 1);
    assert.ok(calls.probe > 0 && calls.probe <= 10);
  }
});

test('an already running tray instance can return immediately without a readiness wait', async () => {
  const { result, calls } = launch([], false);
  assert.equal(await result, 'already-connected');
  assert.deepEqual(calls, { launch: 1, probe: 0, delay: 0 });
});

test("a full-screen startup splash wins over already injected UI until it disappears", async () => {
  const splash = { ...attached, state: 'host-starting' };
  const waiting = launch([splash]);
  assert.equal(await waiting.result, 'cdp-connected-ui-pending');
  assert.equal(waiting.calls.launch, 1);
  const ready = launch([splash, attached]);
  assert.equal(await ready.result, 'connected');
  assert.equal(ready.calls.probe, 2);
});
