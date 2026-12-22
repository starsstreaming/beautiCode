import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

// Offline fallback for sandboxes without a runnable FFmpeg. Record in a
// separate browser so encoder startup and buffers never enter CPU samples.
async function record(page, file, width, height) {
  const base64 = await page.evaluate(async ({ width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, {
      mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 6_000_000,
    });
    const parts = [];
    recorder.ondataavailable = e => parts.push(e.data);
    const stopped = new Promise((resolve, reject) => {
      recorder.onstop = resolve;
      recorder.onerror = e => reject(e.error);
    });
    recorder.start();
    for (let i = 0; i < 90; i++) {
      ctx.fillStyle = '#273246';
      ctx.fillRect(0, 0, width, height);
      for (let j = 0; j < 8; j++) {
        ctx.fillStyle = 'hsl(' + (j * 45) + ',60%,60%)';
        ctx.fillRect(j * width / 8, (1 + Math.sin(i / 14 + j)) * height / 3, width / 8, height / 3);
      }
      await new Promise(resolve => setTimeout(resolve, 1000 / 30));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob(parts));
    });
  }, { width, height });
  await fs.writeFile(file, Buffer.from(base64, 'base64'));
}

export async function generateMedia(dir, recorder, launch) {
  const media = [];
  const browser = recorder ? await launch() : null;
  try {
    const page = await browser?.newPage();
    for (const [width, height] of [[1920, 1080], [3840, 2160]]) {
      const name = height + 'p.' + (recorder ? 'webm' : 'mp4');
      const file = path.join(dir, name);
      if (recorder) await record(page, file, width, height);
      else execFileSync(process.env.FFMPEG || 'ffmpeg', [
        '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=30`,
        '-t', '3', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '4',
        '-pix_fmt', 'yuv420p', file,
      ], { windowsHide: true, timeout: 60_000 });
      media.push({ name, width, height, bytes: (await fs.stat(file)).size });
    }
    return media;
  } finally {
    await browser?.close();
  }
}
