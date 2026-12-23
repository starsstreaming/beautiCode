import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TOKEN, createPluginServer, openEvents } from "./plugin-server.mjs";

test("DSH resumes from the visible player, including its last manual pause", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-video-windows-"));
  const file = path.join(root, "token");
  await fs.writeFile(file, TOKEN);
  const plugin = await createPluginServer(file);
  const streams = [];
  t.after(async () => {
    for (const stream of streams) {
      stream.request.destroy();
      stream.response.destroy();
    }
    await plugin.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const first = "client-first-video", second = "client-second-video";
  for (const id of [first, second]) streams.push(await openEvents(plugin.origin, id));
  const base = plugin.origin + "/__beauticode/";
  const auth = { Authorization: "Bearer " + TOKEN };
  const apply = await fetch(base + "apply", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      generation: 1, media: "video",
      imageUrl: "http://127.0.0.1:45678/media/image?t=poster",
      videoUrl: "http://127.0.0.1:45678/media/video?t=movie",
    }),
  });
  assert.equal(apply.status, 200);
  async function report(clientId, currentTime, visible, paused, videoReady = true) {
    const ack = await fetch(base + "ack", {
      method: "POST",
      headers: { Origin: plugin.origin, "content-type": "application/json" },
      body: JSON.stringify({
        clientId, kind: "render", generation: 1, media: "video", ok: true, visible, videoReady,
        playback: { hasVideo: true, duration: 60, currentTime, paused, muted: true, blocked: false },
      }),
    });
    assert.equal(ack.status, 200);
  }
  async function playback() {
    const response = await fetch(base + "status", { headers: auth });
    return (await response.json()).playback;
  }

  await report(first, 6, false, true);
  await report(second, 33, true, false);
  assert.equal((await playback()).currentTime, 33);
  await report(first, 6, true, true);
  assert.equal((await playback()).currentTime, 33);
  await report(first, 6, false, true);
  await report(second, 34, true, true);
  assert.equal((await playback()).currentTime, 34);
  await report(second, 34, false, true);
  assert.equal(await playback(), null, "no fresh sample from hidden windows");
  await report(first, 0, true, false, false);
  assert.equal(await playback(), null, "poster-only acknowledgements have no valid sample");
});
