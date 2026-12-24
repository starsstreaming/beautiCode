import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const { buildInjectionExpression, loadRendererSource } = await import(process.env.BEAUTICODE_RENDERER_PAYLOAD || '../dist/payload.js');
const browserTest = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? test : test.skip;
const chromium = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? (await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE)).chromium : null;
const launchOptions = {
  headless: true,
  ...(process.env.BEAUTICODE_BROWSER_CHANNEL
    ? { channel: process.env.BEAUTICODE_BROWSER_CHANNEL }
    : process.platform === 'win32'
      ? { channel: 'msedge' }
      : {}),
};
const { runtimeIife, cssText } = await loadRendererSource();
const good = 'data:video/webm;base64,' + (await fs.readFile(new URL('./fixtures/moving-pattern.webm.base64', import.meta.url), 'utf8')).trim().replace(/\s/g, '');
const bad = 'data:video/webm;base64,' + Buffer.from('not a video clip').toString('base64');
const poster = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>');
const inject = (page, generation, dataUrl) => page.evaluate(buildInjectionExpression(runtimeIife, { generation, media: 'video', imageDataUrl: poster, video: { mode: 'data', dataUrl } }, cssText));
const snapshot = page => page.evaluate(() => ({
  state: __BEAUTICODE_BG__.snapshot(),
  error: __BEAUTICODE_BG__.videoError,
  pending: __BEAUTICODE_BG__.pendingPlay,
  nodes: [...document.querySelectorAll('#beauticode-bg-stage video')].map(v => ({
    frames: v.getVideoPlaybackQuality().totalVideoFrames,
    time: v.currentTime,
    paused: v.paused,
    mediaError: v.error?.code ?? null,
  })),
}));
async function ready(page) {
  await page.waitForFunction(() => __BEAUTICODE_BG__.snapshot().videoReady && document.querySelector('video')?.currentTime > 0, null, { timeout: 7000 });
}

browserTest('a failed replacement must keep its healthy fallback distinct from current decode status', async t => {
  const b = await chromium.launch(launchOptions);
  t.after(() => b.close());
  const p = await b.newPage();
  await p.setContent('<main id="root">Fixture</main>');
  await inject(p, 1, good);
  await ready(p);
  await inject(p, 2, bad);
  await p.waitForFunction(() => [...document.querySelectorAll('video')].some(v => v.error?.code === 4), null, { timeout: 5000 });
  await p.waitForTimeout(1000);
  const before = await snapshot(p);
  await p.waitForTimeout(1250);
  const after = await snapshot(p);
  assert.ok(after.state.videoFailed && after.error, 'terminal diagnosis must remain visible');
  assert.equal(after.pending, false);
  assert.equal(after.error.mediaCode, 4);
  assert.equal(after.state.active, true, 'healthy previous generation stays visible');
  assert.equal(after.state.videoReady, false, 'previous video is not evidence of new video readiness');
  assert.ok(after.nodes[0].frames > before.nodes[0].frames, 'fallback still renders');
  await inject(p, 3, good);
  await ready(p);
  assert.equal((await snapshot(p)).state.videoCount, 1, 'healthy switch releases fallback');
  await p.evaluate(() => __BEAUTICODE_BG__.dispose());
  assert.equal(await p.locator('#beauticode-bg-stage video').count(), 0);
});

browserTest('corrupt cold start is reported as failed and a valid follow-up recovers', async t => {
  const b = await chromium.launch(launchOptions);
  t.after(() => b.close());
  const p = await b.newPage();
  await p.setContent('<main id="root">Fixture</main>');
  await inject(p, 1, bad);
  await p.waitForFunction(() => __BEAUTICODE_BG__.videoFailed, null, { timeout: 5500 });
  const state = await snapshot(p);
  assert.equal(state.state.active, false);
  await inject(p, 2, good);
  await ready(p);
  assert.ok((await snapshot(p)).state.active);
});

browserTest('separate windows retain independent manual pause and survive peer disposal', async t => {
  const b = await chromium.launch(launchOptions);
  t.after(() => b.close());
  const ctx = await b.newContext();
  const [a, c] = await Promise.all([ctx.newPage(), ctx.newPage()]);
  for (const p of [a, c]) {
    await p.setContent('<main id="root">Fixture</main>');
    await inject(p, 1, good);
    await ready(p);
  }
  await a.evaluate(() => document.querySelector('video').pause());
  await a.waitForTimeout(200);
  assert.ok((await snapshot(a)).nodes[0].paused);
  assert.equal((await snapshot(c)).nodes[0].paused, false);
  const a1 = (await snapshot(c)).nodes[0].frames;
  await a.evaluate(() => __BEAUTICODE_BG__.dispose());
  await c.waitForFunction(count => document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames > count, a1, { timeout: 5000 });
  assert.equal(await a.locator('#beauticode-bg-stage video').count(), 0);
});

browserTest('a new blob generation does not inherit the previous selected File', async t => {
  const b = await chromium.launch(launchOptions);
  t.after(() => b.close());
  const p = await b.newPage();
  await p.setContent('<main id="root">Fixture</main>');
  const applyBlob = gen => p.evaluate(buildInjectionExpression(runtimeIife, { generation: gen, media: 'video', imageDataUrl: poster, video: { mode: 'blob' } }, cssText));
  const supply = async (name, bytes) => {
    await p.locator('#beauticode-video-input').setInputFiles({ name, mimeType: 'video/webm', buffer: bytes });
    await p.evaluate(() => { window.attach = __BEAUTICODE_BG__.attachVideoFile(); });
  };
  await applyBlob(1);
  await supply('first.webm', Buffer.from(good.split(',')[1], 'base64'));
  await ready(p);
  await applyBlob(2);
  const priorToSupply = await p.evaluate(() => ({
    ready: __BEAUTICODE_BG__.videoReady,
    file: document.querySelector('#beauticode-video-input').files[0]?.name ?? null,
    active: __BEAUTICODE_BG__.snapshot().active,
  }));
  assert.deepEqual(priorToSupply, { ready: false, file: null, active: true });
  await supply('second.webm', Buffer.from(good.split(',')[1], 'base64'));
  await ready(p);
  assert.equal((await snapshot(p)).state.videoCount, 1);
});
