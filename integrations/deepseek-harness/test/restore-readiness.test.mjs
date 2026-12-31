import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createBeauticodeUi } from "../ui-host.mjs";

async function fixture(t, fetch, getBaseUrl = () => "http://127.0.0.1:31677") {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bc-restore-ready-"));
  t.mock.method(globalThis, "fetch", fetch);
  const ui = createBeauticodeUi({ dataRoot, getBaseUrl });
  t.after(async () => {
    await ui.dispose();
    await fs.rm(dataRoot, { recursive: true, force: true });
  });
  return { ui, dataRoot };
}

async function eventually(predicate) {
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await wait(25);
  }
  assert.fail("expected bridge state did not arrive");
}

test("restore retries the current loopback origin after startup failure without another SSE connection", async t => {
  const calls = [];
  let port = 31677;
  const { ui, dataRoot } = await fixture(t, async url => {
    if (url.pathname !== "/__beauticode/version") throw new Error("not a readiness request");
    calls.push(url.href);
    if (calls.length === 1) {
      port = 31678;
      throw new Error("transient startup timeout");
    }
    return Response.json({ protocol: 4 });
  }, () => "http://127.0.0.1:" + port);
  ui.scheduleRestore();
  ui.scheduleRestore();
  await eventually(async () => fs.stat(path.join(dataRoot, "injector.lock")).then(() => true, () => false));
  assert.deepEqual(calls, ["http://127.0.0.1:31677/__beauticode/version", "http://127.0.0.1:31678/__beauticode/version"]);
});

test("bridge retries are bounded and a later connection can request a new attempt", async t => {
  let attempts = 0;
  const { ui } = await fixture(t, async () => {
    attempts++;
    return new Response(null, { status: 503 });
  });
  ui.scheduleRestore();
  await eventually(() => attempts >= 3);
  await wait(750);
  assert.equal(attempts, 3);
  ui.scheduleRestore();
  await eventually(() => attempts === 4);
  await ui.dispose();
  await wait(350);
  assert.equal(attempts, 4);
});

test("disposal cancels the active readiness probe and prevents later work", async t => {
  let attempts = 0;
  let signal;
  const { ui } = await fixture(t, (_url, options) => {
    attempts++;
    signal = options.signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  ui.scheduleRestore();
  await eventually(() => Boolean(signal));
  await ui.dispose();
  assert.equal(signal.aborted, true);
  ui.scheduleRestore();
  await wait(350);
  assert.equal(attempts, 1);
});
