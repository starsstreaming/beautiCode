// Isolated headless Edge benchmark for the Codex wallpaper renderer.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRendererSource, buildInjectionExpression } from '../packages/adapter-codex/src/payload.ts';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { generateMedia } from './benchmark-themes/media.mjs';
import { measure, retained, summary } from './benchmark-themes/metrics.mjs';

const { values } = parseArgs({ options: {
  recorder: { type: 'boolean' }, cycles: { type: 'string', default: '10' },
  ms: { type: 'string', default: '2500' }, out: { type: 'string', default: 'themes-baseline.json' },
} });
const cycles = Number(values.cycles);
const ms = Number(values.ms);
assert(Number.isSafeInteger(cycles) && cycles > 0 && Number.isSafeInteger(ms) && ms >= 500);
assert(/^[\w.-]+\.json$/.test(values.out), '--out must be a JSON filename in TEMP');
const temp = path.resolve(process.env.TEMP || os.tmpdir());
const output = path.join(temp, values.out);
const modulePath = process.env.BEAUTICODE_PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = await import(path.isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);
const executablePath = process.env.BEAUTICODE_EDGE_EXECUTABLE;
const launch = () => chromium.launch({
  headless: true, ...(executablePath ? { executablePath } : { channel: 'msedge' }),
  args: ['--mute-audio', '--disable-background-networking'],
});
const viewport = { width: 1280, height: 720 };
const { runtimeIife, cssText } = await loadRendererSource();
const pattern = await fs.readFile(new URL(
  '../packages/adapter-codex/test/fixtures/moving-pattern.webm.base64', import.meta.url), 'utf8');
const poster = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><path fill="#936" d="M0 0h1920v1080H0z"/><path fill="#69c" d="M0 0h960v540H0z"/></svg>');

async function setup(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await page.setContent(`<!doctype html><html data-theme="dark"><style>
    body{margin:0;color:white}#root{display:flex;height:100vh}aside{width:230px}main{flex:1}
    aside,main{background:#333;border-radius:22px}
    </style><body><div id="root"><aside class="app-shell-left-panel">Sidebar</aside>
    <main><p>Conversation</p><div data-composer-body>Composer</div></main></div></body></html>`);
  await page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    window.benchUrls = new Set();
    URL.createObjectURL = blob => {
      const url = create(blob);
      window.benchUrls.add(url);
      return url;
    };
    URL.revokeObjectURL = url => { window.benchUrls.delete(url); revoke(url); };
  });
  // Warm the Playwright utility world before the clean listener/heap sample.
  await page.waitForFunction(() => document.querySelector('main') !== null);
  await page.locator('main').count();
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  return { page, cdp, windowId, generation: 0 };
}

async function apply(target, clip) {
  const { page } = target;
  const generation = ++target.generation;
  const video = clip === 'fixture'
    ? { mode: 'data', dataUrl: 'data:video/webm;base64,' + pattern.replace(/\s/g, '') }
    : clip ? { mode: 'blob' } : null;
  const expression = buildInjectionExpression(runtimeIife, {
    generation, media: video ? 'video' : 'image', imageDataUrl: poster, video,
  }, cssText);
  const start = performance.now();
  await page.evaluate(expression);
  if (video?.mode === 'blob') {
    assert(await page.evaluate(() => window.__BEAUTICODE_BG__.ensureVideoInput()));
    await page.locator('#beauticode-video-input').setInputFiles(path.join(dir, clip.name), { timeout: 5000 });
    assert(await page.evaluate(() => window.__BEAUTICODE_BG__.attachVideoFile()));
  }
  await page.waitForFunction(({ generation, video, width, height }) => {
    const s = window.__BEAUTICODE_BG__.snapshot();
    if (s.generation !== generation || !s.active) return false;
    if (!video) return s.imageLoaded && !s.hasVideo;
    const v = document.querySelector('#beauticode-bg-stage video');
    return s.videoReady && s.videoCount === 1 && !v.paused && v.currentTime > 0 &&
      (!width || (v.videoWidth === width && v.videoHeight === height));
  }, { generation, video: !!video, width: clip?.width, height: clip?.height }, { timeout: 8000 });
  return Math.round((performance.now() - start) * 100) / 100;
}

async function visibility(page, hidden) {
  // Headless Edge can keep every window visible. Exercise renderer policy
  // without claiming OS occlusion, timer throttling or decoder suspension.
  await page.evaluate(hidden => {
    if (hidden) {
      Object.defineProperties(document, {
        hidden: { configurable: true, value: true },
        visibilityState: { configurable: true, value: 'hidden' },
      });
    } else {
      delete document.hidden;
      delete document.visibilityState;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function benchmark(browser, media) {
  const [hd, uhd] = media;
  const session = await browser.newBrowserCDPSession();
  const context = await browser.newContext({ viewport, colorScheme: 'dark', offline: true });
  const errors = [];
  context.on('page', p => p.on('pageerror', e => errors.push(e.message)));
  const first = await setup(await context.newPage());
  const { page } = first;
  const targets = [first];
  const samples = {};
  async function sample(name) {
    const result = await measure(session, targets, ms);
    samples[name] = result;
    console.log(name, result.cpuPercentOfOneCore, '% CPU', result.windows.map(w => w.frames), 'frames');
    return result.windows;
  }
  const clean = await retained(first);
  await sample('idle');
  await apply(first);
  await sample('static');
  await apply(first, 'fixture');
  const warm = await retained(first);
  const switches = { toImage: [], to1080p: [], toFixture: [] };
  const checkpoints = [];
  for (let i = 1; i <= cycles; i++) {
    switches.toImage.push(await apply(first));
    switches.to1080p.push(await apply(first, hd));
    switches.toFixture.push(await apply(first, 'fixture'));
    if (i === 1 || i === Math.ceil(cycles / 2) || i === cycles) {
      checkpoints.push({ cycle: i, ...await retained(first) });
    }
  }
  const latency = Object.fromEntries(Object.entries(switches).map(([key, times]) => [key, summary(times)]));
  await apply(first, hd);
  assert((await sample('video1080p'))[0].frames > 0);
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-bc-blur-user', 'true');
    document.documentElement.style.setProperty('--bc-bg-blur', '8px');
    window.BeauticodeBackgroundDim.set(.55);
  });
  assert.match((await sample('blurAndDim'))[0].filter, /blur\(8px\)/);
  await page.evaluate(() => {
    document.documentElement.removeAttribute('data-bc-blur-user');
    document.documentElement.style.removeProperty('--bc-bg-blur');
    window.BeauticodeBackgroundDim.clear();
  });
  const resumeMs = [];
  for (let i = 0; i < cycles; i++) {
    await page.evaluate(() => document.querySelector('video').pause());
    if (!i) assert.equal((await sample('paused'))[0].playing, 0);
    const start = performance.now();
    await page.evaluate(async () => {
      const video = document.querySelector('video');
      await video.play();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No frame after resume')), 5000);
        video.requestVideoFrameCallback(() => { clearTimeout(timer); resolve(); });
      });
    });
    resumeMs.push(Math.round((performance.now() - start) * 100) / 100);
  }
  latency.resume = summary(resumeMs);
  assert((await sample('resumed'))[0].frames > 0);
  await apply(first, uhd);
  assert((await sample('video2160p'))[0].frames > 0);
  await apply(first, hd);
  const { targetInfo } = await first.cdp.send('Target.getTargetInfo');
  const newPage = context.waitForEvent('page');
  await first.cdp.send('Target.createTarget', {
    browserContextId: targetInfo.browserContextId, newWindow: true, url: 'about:blank',
  });
  const second = await setup(await newPage);
  assert.notEqual(first.windowId, second.windowId);
  targets.push(second);
  await apply(second, hd);
  assert((await sample('twoWindows')).every(w => w.frames > 0 && w.visibility === 'visible'));
  await visibility(second.page, true);
  assert.equal((await sample('secondHiddenSimulated'))[1].visibility, 'hidden');
  await visibility(second.page, false);
  assert((await sample('bothVisibleAgain')).every(w => w.frames > 0 && w.visibility === 'visible'));
  for (const target of targets) await target.page.evaluate(() => window.__BEAUTICODE_BG__.dispose());
  await sample('disposed');
  const teardown = await Promise.all(targets.map(retained));
  await context.close();
  return { clean, warm, switches, checkpoints, latency, resumeMs, samples, teardown, errors };
}

await fs.access(output).then(() => { throw new Error('Choose a new --out filename: ' + output); },
  error => { if (error.code !== 'ENOENT') throw error; });
const dir = await fs.mkdtemp(path.join(temp, 'beauticode-bench-'));
try {
  const media = await generateMedia(dir, values.recorder, launch);
  const browser = await launch();
  try {
    const report = {
      revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8', windowsHide: true }).trim(),
      started: new Date().toISOString(), node: process.version, edge: browser.version(),
      platform: process.platform, logicalCpus: os.cpus().length, viewport, cycles, ms,
      generator: values.recorder ? 'Edge MediaRecorder VP8' : 'FFmpeg testsrc2 H.264',
      media, ...await benchmark(browser, media),
    };
    await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(output);
    assert.deepEqual(report.errors, []);
    for (const w of report.teardown) {
      assert.equal(w.stages + w.videos + w.images + w.inputs + w.liveBlobUrls, 0, 'media retained after dispose');
    }
  } finally {
    await browser.close();
  }
} finally {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
