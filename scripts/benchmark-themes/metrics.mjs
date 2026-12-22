import { setTimeout as delay } from 'node:timers/promises';

const round = value => Math.round(value * 100) / 100;

export function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = p => sorted[Math.ceil(p * sorted.length) - 1];
  return { count: values.length, medianMs: quantile(.5), p95Ms: quantile(.95), maxMs: sorted.at(-1) };
}

async function snapshot({ page, cdp }) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const { JSHeapUsedSize, TaskDuration } = Object.fromEntries(metrics.map(m => [m.name, m.value]));
  const dom = await cdp.send('Memory.getDOMCounters');
  const state = await page.evaluate(() => {
    const video = document.querySelector('video');
    const quality = video?.getVideoPlaybackQuality();
    const count = selector => document.querySelectorAll(selector).length;
    return {
      visibility: document.visibilityState, stages: count('#beauticode-bg-stage'),
      inputs: count('input[type=file]'), images: count('img'), videos: count('video'),
      liveBlobUrls: window.benchUrls.size,
      playing: [...document.querySelectorAll('video')].filter(v => !v.paused && !v.ended).length,
      filter: video ? getComputedStyle(video).filter : null,
      totalFrames: quality?.totalVideoFrames ?? 0, droppedFrames: quality?.droppedVideoFrames ?? 0,
    };
  });
  return { ...dom, ...state, heapBytes: JSHeapUsedSize, taskSeconds: TaskDuration };
}

export async function retained(target) {
  await target.cdp.send('HeapProfiler.collectGarbage');
  const state = await snapshot(target);
  // CDP's aggregate includes Playwright's isolated world and detached nodes.
  // Also count listeners on the specific live targets used for playback.
  const listeners = {};
  const { cdp } = target;
  try {
    for (const expression of ['window', 'document', 'document.querySelector("video")']) {
      const { result } = await cdp.send('Runtime.evaluate', { expression, objectGroup: 'bench' });
      if (!result.objectId) continue;
      const events = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      const counts = {};
      for (const { type } of events.listeners) counts[type] = (counts[type] ?? 0) + 1;
      listeners[expression.startsWith('document.') ? 'video' : expression] = counts;
    }
    return { ...state, listeners };
  } finally {
    await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'bench' });
  }
}

// Measure actual process CPU seconds in this isolated Edge instance only.
// Per-window TaskDuration is renderer main-thread wall time, not process CPU.
export async function measure(session, targets, ms) {
  await delay(300);
  const before = await Promise.all(targets.map(snapshot));
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  const start = performance.now();
  await delay(ms);
  const end = await session.send('SystemInfo.getProcessInfo');
  const elapsedMs = performance.now() - start;
  let cpuSeconds = 0;
  for (const process of end.processInfo) {
    const old = processInfo.find(p => p.id === process.id && p.type === process.type);
    cpuSeconds += process.cpuTime - (old?.cpuTime ?? 0);
  }
  const after = await Promise.all(targets.map(snapshot));
  const windows = after.map((state, i) => ({
    ...state,
    taskMs: round((state.taskSeconds - before[i].taskSeconds) * 1000),
    frames: state.totalFrames - before[i].totalFrames,
    dropped: state.droppedFrames - before[i].droppedFrames,
  }));
  return {
    elapsedMs: round(elapsedMs), cpuMs: round(cpuSeconds * 1000),
    cpuPercentOfOneCore: round(cpuSeconds * 100_000 / elapsedMs), windows,
  };
}
