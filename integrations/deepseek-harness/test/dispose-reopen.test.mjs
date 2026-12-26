import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureInProcessSession, stopInProcessSession } from '../host-apply.mjs';

test('a reopen and duplicate dispose wait for the prior DSH session to release its host lock', async () => {
  const dataRoot = 'fixture-dispose-reopen';
  const events = [];
  const gate = Promise.withResolvers();
  let lock = false;
  let stopCalls = 0;
  class Session {
    async start() {
      events.push('start');
      assert.equal(lock, false, 'old session still holds the per-root DSH injector lock');
      lock = true; this.isOpen = true;
    }
    async stop() {
      stopCalls++; this.isOpen = false;
      events.push('closing'); await gate.promise;
      lock = false; events.push('released');
    }
  }
  const options = { dataRoot, baseUrl: 'http://127.0.0.1:3080',
    _deps: { hasLiveTray: async () => false, hasLiveTrayClaim: async () => false,
      loadAdapter: async () => ({ DshSession: Session }) } };
  await ensureInProcessSession(options);
  const closing = stopInProcessSession(dataRoot);
  await new Promise(setImmediate);
  let secondStopDone = false;
  const secondStop = stopInProcessSession(dataRoot).then(() => { secondStopDone = true; });
  const reopened = ensureInProcessSession(options);
  reopened.catch(() => {});
  await new Promise(setImmediate);
  try {
    assert.deepEqual(events, ['start', 'closing']);
    assert.equal(secondStopDone, false, 'a concurrent stop must not falsely report completion');
    gate.resolve();
    await Promise.all([closing, secondStop]);
    assert.equal((await reopened).isOpen, true);
    assert.equal(stopCalls, 1);
    assert.deepEqual(events, ['start', 'closing', 'released', 'start']);
  } finally {
    gate.resolve();
    await Promise.allSettled([closing, secondStop, reopened]);
    await stopInProcessSession(dataRoot);
  }
});
