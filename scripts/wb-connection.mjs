import { waitForWorkBuddyWorkspace } from './wb-startup-media.mjs';

const MAX_CDP_JSON_BYTES = 1_000_000;
async function fetchBoundedJson(url) {
  const r = await fetch(url, { redirect: 'error' });
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  const declared = Number(r.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_CDP_JSON_BYTES) {
    throw new Error(`CDP JSON exceeded ${MAX_CDP_JSON_BYTES} bytes`);
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_CDP_JSON_BYTES) {
    throw new Error(`CDP JSON exceeded ${MAX_CDP_JSON_BYTES} bytes`);
  }
  return JSON.parse(buf.toString('utf8'));
}
async function fetchTargets(port) {
  const list = await fetchBoundedJson(`http://127.0.0.1:${port}/json/list`);
  if (!Array.isArray(list)) throw new Error('/json/list is not an array');
  if (list.length > 500) throw new Error('/json/list exceeded target count safety cap');
  return list;
}
function openWs(wsUrl, openTimeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const handlers = [];
    const send = (method, params = {}, timeoutMs = 0) => new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) {
        rej(new Error('CDP WebSocket disconnected'));
        return;
      }
      const i = ++id;
      const timer = timeoutMs ? setTimeout(() => { pending.delete(i); rej(new Error('CDP command timed out')); }, timeoutMs) : null;
      pending.set(i, { res, rej, timer });
      try { ws.send(JSON.stringify({ id: i, method, params })); }
      catch (error) {
        pending.delete(i);
        if (timer) clearTimeout(timer);
        rej(error);
      }
    });
    ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (p.timer) clearTimeout(p.timer);
        m.error ? p.rej(new Error(`${m.error.code || ''} ${m.error.message || ''}`.trim())) : p.res(m.result);
        return;
      }
      if (m.method) for (const cb of handlers) { try { cb(m); } catch {} }
    });
    const onEvent = (cb) => handlers.push(cb);
    let openTimer = null;
    if (openTimeoutMs > 0) openTimer = setTimeout(() => { ws.close(); reject(new Error('CDP WebSocket open timed out')); }, openTimeoutMs);
    ws.addEventListener('open', () => {
      if (openTimer) clearTimeout(openTimer);
      resolve({ ws, send, onEvent, close: () => ws.close() });
    }, { once: true });
    ws.addEventListener('error', (event) => {
      if (openTimer) clearTimeout(openTimer);
      const detail = 'message' in event && typeof event.message === 'string' && event.message;
      reject(new Error(`WS error: ${detail || 'connection failed'}`));
    }, { once: true });
    ws.addEventListener('close', () => {
      if (openTimer) clearTimeout(openTimer);
      reject(new Error('CDP WebSocket closed before open'));
      for (const p of pending.values()) { if (p.timer) clearTimeout(p.timer); p.rej(new Error('CDP WebSocket disconnected')); }
      pending.clear();
    });
  });
}
export async function evaluate(c, expression, timeoutMs = 0, contextId) {
  const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, contextId }, timeoutMs);
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 200));
  return r.result?.value;
}

// Own the socket until the workspace is ready and the session has finished.
// A rejected startup probe must not leave an idle renderer connection behind.
export async function withWorkBuddyConnection({
  port, pickWorkBuddyTarget, assertLoopbackDebuggerUrl, clean, run,
  targets = fetchTargets, open = openWs, probe = waitForWorkBuddyWorkspace,
}) {
  const page = pickWorkBuddyTarget(await targets(port));
  if (!page) throw new Error('no WorkBuddy renderer page target');
  const c = await open(assertLoopbackDebuggerUrl(page.webSocketDebuggerUrl, port));
  try {
    if (!clean) await probe(expression => evaluate(c, expression, 2_000));
    if (c.ws && c.ws.readyState !== WebSocket.OPEN) throw new Error('CDP WebSocket disconnected');
    return await run(c);
  } finally {
    c.close();
  }
}
