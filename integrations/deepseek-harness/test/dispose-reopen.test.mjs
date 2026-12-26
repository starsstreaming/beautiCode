import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureInProcessSession, stopInProcessSession } from '../host-apply.mjs';

for (const action of ['dispose', 'switch']) {
  test('pending callers revalidate immediately after start: ' + action, async t => {
    const dataRoot = 'fixture-after-start-' + action;
    t.after(() => stopInProcessSession(dataRoot));
    let changing;
    const gate = Promise.withResolvers();
    class Session {
      constructor({baseUrl}) { this.url = baseUrl; }
      async start() {
        this.isOpen = true;
        if (this.url.endsWith('3080')) await gate.promise;
      }
      async stop() { this.isOpen = false; }
    }
    const options = {dataRoot, baseUrl:'http://127.0.0.1:3080', _deps:{
      hasLiveTray:async()=>false, hasLiveTrayClaim:async()=>false, loadAdapter:async()=>({DshSession:Session}),
    }};
    const waiters = Promise.allSettled([ensureInProcessSession(options),ensureInProcessSession(options)]);
    await new Promise(setImmediate);
    gate.resolve();
    queueMicrotask(()=>queueMicrotask(()=>{
      changing = action==='dispose' ? stopInProcessSession(dataRoot)
        : ensureInProcessSession({...options,baseUrl:'http://127.0.0.1:3090'});
    }));
    const results = await waiters;
    const replacement = await changing;
    for (const result of results) {
      if (action==='dispose') assert.equal(result.reason?.code,'DSH_SESSION_DISPOSED');
      else assert.equal(result.value,replacement);
    }
  });
}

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
