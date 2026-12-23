import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assessReadiness,
  browserIdFromVersion,
  buildInjectionExpression,
  slimCodexCdpPayload,
  TINY_PNG_DATA_URL,
  MAX_CDP_DATA_URL_CHARS,
  CodexHostApplier,
  isCandidatePageTarget,
  MemoryHostApplier,
  readBoundedJson,
  runApplyOnce,
  runWatch,
  validatedDebuggerUrl,
  acquireInjectorLock,
  CdpError,
  parseRemoteDebuggingFlags,
  discoverCdpEndpoints,
  getCodexLaunchGuidance,
  BeautiSession,
  DEFAULT_CODEX_CDP_PORT,
  codexInstallCandidates,
  pickAvailableCodexPort,
  ensureCodexCdp,
} from "../dist/index.js";
import { startMockCdp } from "./mock-cdp.js";
import { installSkinFromCenter } from "../dist/skin-center.js";
import { BackgroundStore } from "@beauticode/core";
import http from "node:http";
import net from "node:net";
import {
  buildCodexLaunchCommand,
} from "../dist/launch.js";
import {
  buildWindowsCodexProcessStartScript,
} from "../dist/startup-repair.js";
import {
  CodexStartupRepairController,
  classifyCodexStartupProcess,
} from "../dist/startup-policy.js";
import {
  looksLikeCodexMain,
  parseAppxCodexInstallLocations,
} from "../dist/processes.js";

async function themeFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-codex-theme-"));
  const mock = await startMockCdp();
  const session = new BeautiSession({
    port: mock.port,
    dataRoot: path.join(root, "data"),
    bundledGallery: false,
    autoDiscover: false,
    deferHostConnect: false,
    pollMs: 60_000,
    verifyDeadlineMs: 5_000,
  });
  t.after(async () => {
    await session.stop();
    await mock.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const image = async (name) => {
    const file = path.join(root, name);
    await fs.writeFile(file, Buffer.from(TINY_PNG_DATA_URL.split(",")[1], "base64"));
    return { type: "image", source: "local", imagePath: await fs.realpath(file) };
  };
  await session.start();
  return { session, mock, a: await image("a.png"), b: await image("b.png") };
}

test("Codex keeps a second apply out until the first theme is saved", async (t) => {
  const { session, a, b } = await themeFixture(t);
  const save = session.store.saveCurrentTheme.bind(session.store);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(session.store, "saveCurrentTheme", async (...args) => {
    entered.resolve();
    await resume.promise;
    return save(...args);
  }, { times: 1 });
  const first = session.applyAndSaveTheme(a, "First");
  await Promise.race([entered.promise, first]);
  let second;
  let overlapping;
  try {
    second = await session.apply(b);
    overlapping = session.saveCurrentTheme("Overlapping").catch(error => error.message);
  } finally {
    resume.resolve();
  }
  const result = await first;
  assert.equal(result.ok, true, result.error);
  const saved = await session.store.loadSavedTheme(result.theme.id);
  assert.equal(saved.input.imagePath, a.imagePath);
  assert.equal(second.ok, false);
  assert.match(second.error, /already in progress/);
  assert.match(await overlapping, /already in progress/);
  assert.equal((await session.apply(b)).ok, true);
});

test("Codex rolls back the host and active media when saving an import fails", async (t) => {
  const { session, mock, a, b } = await themeFixture(t);
  const original = await session.applyAndSaveTheme(a, "Original");
  assert.equal(original.ok, true, original.error);
  const result = await session.applyAndSaveTheme(b, "invalid/name");
  assert.equal(result.ok, false);
  assert.match(result.error, /illegal characters/);
  assert.equal(result.rolledBack, true);
  const { manifest, themeId } = await session.status();
  assert.equal(manifest.background.source.path, a.imagePath);
  assert.equal(themeId, original.theme.id);
  assert.equal(mock.state.runtime.__BEAUTICODE_BG__.generation, manifest.generation);
  assert.deepEqual((await session.listSavedThemes()).map(theme => theme.id), [themeId]);
});

test("Codex removes a newly saved theme if finalization later fails", async (t) => {
  const { session, a, b } = await themeFixture(t);
  assert.equal((await session.apply(a)).ok, true);
  t.mock.method(session.store, "clearSnapshot", async () => {
    throw new Error("snapshot cleanup failed");
  }, { times: 1 });
  const result = await session.applyAndSaveTheme(b, "Temporary");
  assert.equal(result.rolledBack, true);
  assert.equal((await session.status()).manifest.background.source.path, a.imagePath);
  assert.deepEqual(await session.listSavedThemes(), []);
});

test("Codex status identifies saved and reselected images without polling video progress", async (t) => {
  const { session, a, b } = await themeFixture(t);
  const first = await session.applyAndSaveTheme(a, "Photo");
  assert.equal((await session.status()).themeId, first.theme.id);
  await session.apply(b);
  assert.equal((await session.status()).themeId, null);
  const second = await session.saveCurrentTheme("Other");
  assert.equal((await session.status()).themeId, second.id);
  await session.useSavedTheme(first.theme.id);
  assert.equal((await session.status()).themeId, first.theme.id);
  const position = t.mock.method(session.host, "getPlaybackPosition");
  await session.persistBoundThemeProgress();
  assert.equal(position.mock.callCount(), 0);
  await session.deleteSavedTheme(first.theme.id);
  assert.equal((await session.status()).themeId, null);
});

test("Codex cannot delete a theme while it is being restored", async (t) => {
  const { session, a, b } = await themeFixture(t);
  const first = await session.applyAndSaveTheme(a, "Photo");
  const second = await session.applyAndSaveTheme(b, "Other");
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(session, "ensureHost", async () => {
    entered.resolve();
    await resume.promise;
  }, { times: 1 });
  const restoring = session.useSavedTheme(first.theme.id);
  await Promise.race([entered.promise, restoring]);
  let deletion;
  try {
    deletion = await session.deleteSavedTheme(first.theme.id).catch(error => error.message);
  } finally {
    resume.resolve();
  }
  const result = await restoring;
  assert.equal(result.ok, true, result.error);
  const { themeId } = await session.status();
  const saved = await session.listSavedThemes();
  assert.equal(themeId, first.theme.id);
  assert.ok(saved.some(theme => theme.id === themeId), "active theme was deleted during restore");
  assert.match(deletion, /already in progress/);
  assert.equal(await session.deleteSavedTheme(second.theme.id), true);
  assert.equal((await session.status()).themeId, first.theme.id);
  assert.equal(await session.deleteSavedTheme(first.theme.id), true);
  assert.equal((await session.status()).themeId, null);
});

test("Codex keeps restores out until deletion finishes and unlocks on failure", async (t) => {
  const { session, a } = await themeFixture(t);
  const first = await session.applyAndSaveTheme(a, "Photo");
  const resume = Promise.withResolvers();
  const remove = t.mock.method(session.store, "deleteSavedTheme", async () => {
    await resume.promise;
    throw new Error("delete failed");
  }, { times: 1 });
  const deleting = session.deleteSavedTheme(first.theme.id);
  assert.equal(remove.mock.callCount(), 1);
  const restoring = session.useSavedTheme(first.theme.id);
  resume.resolve();
  await assert.rejects(deleting, /delete failed/);
  const result = await restoring;
  assert.equal(result.ok, false);
  assert.match(result.error, /already in progress/);
  assert.equal((await session.status()).themeId, first.theme.id);
  assert.equal((await session.useSavedTheme(first.theme.id)).ok, true);
});

test("Codex drains a pending theme deletion before releasing the session lock", async (t) => {
  const { session, a } = await themeFixture(t);
  const first = await session.applyAndSaveTheme(a, "Photo");
  const resume = Promise.withResolvers();
  const remove = session.store.deleteSavedTheme.bind(session.store);
  t.mock.method(session.store, "deleteSavedTheme", async (id) => {
    await resume.promise;
    assert.ok(session.releaseLock);
    return remove(id);
  }, { times: 1 });
  const deleting = session.deleteSavedTheme(first.theme.id);
  const stopping = session.stop();
  try {
    await assert.rejects(session.deleteSavedTheme(first.theme.id), /Session is not started/);
  } finally {
    resume.resolve();
  }
  assert.equal(await deleting, true);
  await stopping;
  assert.equal(session.releaseLock, null);
});

test("a queued switch reserves ownership before immediate delete, save and reapply", async t => {
  const { session, a } = await themeFixture(t);
  const { theme } = await session.applyAndSaveTheme(a, "First");
  const applying = session.useSavedTheme(theme.id);
  const busy = session.isBusy;
  const [result, deletion, save, reapply] = await Promise.allSettled([
    applying, session.deleteSavedTheme(theme.id), session.saveCurrentTheme("Second"), session.reapply(),
  ]);
  assert.equal(busy, true);
  assert.equal(result.value.ok, true);
  assert.match(deletion.reason.message, /already in progress/);
  assert.match(save.reason.message, /already in progress/);
  assert.equal(reapply.value.ok, false);
  assert.equal(session.isBusy, false);
});

test("Codex serializes window selections and keeps the last valid switch", async (t) => {
  const { session, a, b } = await themeFixture(t);
  const first = await session.applyAndSaveTheme(a, "First");
  const second = await session.applyAndSaveTheme(b, "Second");
  const results = await Promise.all([
    session.useSavedTheme(first.theme.id),
    session.useSavedTheme(second.theme.id),
    session.useSavedTheme("missing"),
  ]);
  assert.deepEqual(results.map(r => r.ok), [true, true, false]);
  const { themeId, manifest } = await session.status();
  assert.equal(themeId, second.theme.id);
  assert.equal(manifest.background.source.path, b.imagePath);
});

test("a slow gallery download yields only to a successful later selection", async (t) => {
  const { session, a } = await themeFixture(t);
  const first = await session.applyAndSaveTheme(a, "First");
  const id = "skin-abcdefgh";
  const png = await fs.readFile(a.imagePath);
  let gate;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (new URL(url).hostname === "127.0.0.1") return originalFetch(url, options);
    if (new URL(url).pathname.endsWith(id)) {
      await gate.promise;
      return Response.json({ id, name: "Gallery", type: "image", status: "approved", version: "v1" });
    }
    return new Response(png, { headers: { "content-type": "image/png" } });
  });
  for (const valid of [true, false]) {
    gate = Promise.withResolvers();
    const installing = installSkinFromCenter(session, id);
    const selection = await session.useSavedTheme(valid ? first.theme.id : "missing");
    gate.resolve();
    const result = await installing;
    assert.equal(selection.ok, valid, selection.error);
    assert.equal(result.ok, !valid, result.error);
    assert.equal((await session.status()).themeId, valid ? first.theme.id : result.theme.id);
  }
});

test("Codex continues saving the restored video's progress after a failed switch", async (t) => {
  const { session, a } = await themeFixture(t);
  const videoPath = path.join(path.dirname(a.imagePath), "clip.mp4");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d70343156494431", "hex"));
  const first = await session.applyAndSaveTheme({ type: "video", videoPath, startAt: 12 }, "First");
  assert.equal(first.ok, true, first.error);
  const failed = await session.applyAndSaveTheme(a, "invalid/name");
  assert.equal(failed.rolledBack, true);
  t.mock.method(session.host, "getPlaybackPosition", async () =>
    ({ ok: true, hasVideo: true, currentTime: 18, duration: 100 }));
  await session.persistBoundThemeProgress();
  assert.equal(await session.store.getSavedThemeVideoPosition(first.theme.id), 18);
});

test("Codex unbinds a fenced video theme instead of inheriting rolled-back generation", async (t) => {
  const { session, a } = await themeFixture(t);
  const videoPath = path.join(path.dirname(a.imagePath), "clip.mp4");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d70343156494431", "hex"));
  const first = await session.applyAndSaveTheme({ type: "video", videoPath, startAt: 12 }, "First");
  assert.equal(first.ok, true, first.error);

  // Simulate an offline same-ID replacement that fences the active generation.
  const metaPath = path.join(session.store.paths.savedDir, first.theme.id, "theme.json");
  const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
  meta.minActiveGeneration = first.generation + 1;
  meta.videoPositionSec = 45;
  delete meta.savedGeneration;
  delete meta.activeUpdatedAt;
  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");

  const failed = await session.applyAndSaveTheme(a, "invalid/name");
  assert.equal(failed.rolledBack, true);
  assert.equal((await session.status()).themeId, null);

  t.mock.method(session.host, "getPlaybackPosition", async () =>
    ({ ok: true, hasVideo: true, currentTime: 99, duration: 100 }));
  await session.persistBoundThemeProgress();
  assert.equal(await session.store.getSavedThemeVideoPosition(first.theme.id), 45);
});

test("Codex ignores a late playback sample from the previous video theme", async (t) => {
  const { session, a } = await themeFixture(t);
  const videoPath = path.join(path.dirname(a.imagePath), "clip.mp4");
  await fs.writeFile(videoPath, Buffer.from("000000186674797069736f6d0000020069736f6d6d70343156494431", "hex"));
  const input = { type: "video", imagePath: a.imagePath, videoPath };
  const first = await session.applyAndSaveTheme({ ...input, startAt: 12 }, "First");
  assert.equal(first.ok, true, first.error);
  assert.equal(await session.store.getSavedThemeVideoPosition(first.theme.id), 12);

  const sample = Promise.withResolvers();
  const position = t.mock.method(session.host, "getPlaybackPosition", () => sample.promise, { times: 1 });
  const pending = session.persistBoundThemeProgress();
  assert.equal(position.mock.callCount(), 1);
  const second = await session.applyAndSaveTheme({ ...input, startAt: 24 }, "Second");
  sample.resolve({ ok: true, hasVideo: true, currentTime: 75, duration: 100 });
  await pending;
  assert.equal(second.ok, true, second.error);
  assert.equal(await session.store.getSavedThemeVideoPosition(second.theme.id), 24);
  assert.equal((await session.status()).themeId, second.theme.id);

  const other = new BackgroundStore({ root: session.dataRoot });
  await other.useSavedTheme(second.theme.id);
  await other.updateSavedThemeVideoPosition(second.theme.id, 6);
  await session.persistBoundThemeProgress();
  assert.equal(await other.getSavedThemeVideoPosition(second.theme.id), 6);
  assert.equal((await session.status()).themeId, null);
});

test("BeautiSession reapply reconnects after CDP browser identity changes", async () => {
  const mock = await startMockCdp();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-restart-"));
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const imagePath = path.join(root, "a.png");
  await fs.writeFile(imagePath, png);
  const errors = [];
  const session = new BeautiSession({
    port: mock.port,
    dataRoot: path.join(root, "data"),
    verifyDeadlineMs: 5_000,
    pollMs: 10_000,
    autoDiscover: false,
    deferHostConnect: false,
    onError: (err) => errors.push(err),
  });
  try {
    await session.start();
    const applied = await session.apply({ type: "image", imagePath });
    assert.equal(applied.ok, true, applied.ok ? "" : applied.error);

    mock.rotateBrowserIdentity("test-browser-after-restart");
    const reapplied = await session.reapply();

    assert.equal(reapplied.ok, true, reapplied.ok ? "" : reapplied.error);
    assert.equal(session.isHostReady, true);
    assert.equal(errors.length, 0);
  } finally {
    await session.stop();
    await mock.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("BeautiSession stop drains a deferred startup and releases its lock", async () => {
  const mock = await startMockCdp();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-stop-"));
  const dataRoot = path.join(root, "data");
  const session = new BeautiSession({
    port: mock.port,
    dataRoot,
    pollMs: 50,
    deferHostConnect: true,
    autoDiscover: false,
  });
  await session.start();
  await session.stop();
  assert.equal(session.isOpen, false);
  assert.equal(session.isHostReady, false);
  const release = await acquireInjectorLock(dataRoot, mock.port);
  await release();
  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("BeautiSession fish mode requires background and toggles", async () => {
  const mock = await startMockCdp();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-fish-"));
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const imagePath = path.join(root, "a.png");
  await fs.writeFile(imagePath, png);
  const session = new BeautiSession({
    port: mock.port,
    dataRoot: path.join(root, "data"),
    verifyDeadlineMs: 5_000,
    pollMs: 200,
    autoDiscover: false,
    deferHostConnect: false,
  });
  try {
    await session.start();
    // Refuse without background.
    const denied = await session.setFishMode(true);
    assert.equal(denied.ok, false);
    assert.equal(denied.fish, false);
    assert.match(String(denied.error || ""), /No active background/i);

    const applied = await session.apply({ type: "image", imagePath });
    assert.equal(applied.ok, true, applied.ok ? "" : applied.error);

    const on = await session.setFishMode(true);
    assert.equal(on.ok, true, on.ok ? "" : on.error);
    assert.equal(on.fish, true);
    assert.equal(session.isFishMode, true);
    const stOn = await session.status();
    assert.equal(stOn.fish, true);

    const off = await session.setFishMode(false);
    assert.equal(off.ok, true, off.ok ? "" : off.error);
    assert.equal(off.fish, false);
    assert.equal(session.isFishMode, false);

    // Re-enter then clear must drop fish.
    const on2 = await session.setFishMode(true);
    assert.equal(on2.ok, true, on2.ok ? "" : on2.error);
    const cleared = await session.apply({ type: "clear" });
    assert.equal(cleared.ok, true, cleared.ok ? "" : cleared.error);
    assert.equal(session.isFishMode, false);
    const stClear = await session.status();
    assert.equal(stClear.fish, false);
  } finally {
    await session.stop();
    await mock.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("BeautiSession video mute defaults on and toggles without rebuild", async () => {
  const mock = await startMockCdp();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-mute-"));
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const imagePath = path.join(root, "a.png");
  await fs.writeFile(imagePath, png);
  const session = new BeautiSession({
    port: mock.port,
    dataRoot: path.join(root, "data"),
    verifyDeadlineMs: 5_000,
    pollMs: 200,
    autoDiscover: false,
    deferHostConnect: false,
  });
  try {
    await session.start();
    assert.equal(session.isVideoMuted, true);
    const st0 = await session.status();
    assert.equal(st0.muted, true);

    // Preference can be set before media exists.
    const open = await session.setMuted(false);
    assert.equal(open.ok, true, open.ok ? "" : open.error);
    assert.equal(open.muted, false);
    assert.equal(session.isVideoMuted, false);

    const applied = await session.apply({ type: "image", imagePath });
    assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
    // Preference survives apply.
    assert.equal(session.isVideoMuted, false);

    const silent = await session.setMuted(true);
    assert.equal(silent.ok, true, silent.ok ? "" : silent.error);
    assert.equal(silent.muted, true);
    assert.equal(session.isVideoMuted, true);
    const st1 = await session.status();
    assert.equal(st1.muted, true);
  } finally {
    await session.stop();
    await mock.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("BeautiSession background tone changes CSS only and survives publish", async () => {
  const mock = await startMockCdp();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-tone-"));
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const imagePath = path.join(root, "a.png");
  await fs.writeFile(imagePath, png);
  const session = new BeautiSession({
    port: mock.port,
    dataRoot: path.join(root, "data"),
    verifyDeadlineMs: 5_000,
    pollMs: 200,
    autoDiscover: false,
    deferHostConnect: false,
  });
  try {
    await session.start();
    const applied = await session.apply({ type: "image", imagePath });
    assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
    const generation = applied.generation;

    const light = await session.setBackgroundTone("light");
    assert.equal(light.ok, true, light.ok ? "" : light.error);
    assert.equal(light.tone, "light");
    const auto = await session.setBackgroundTone("auto");
    assert.equal(auto.ok, true, auto.ok ? "" : auto.error);
    const status = await session.status();
    assert.equal(status.tone, "auto");
    assert.equal(status.manifest.generation, generation);
  } finally {
    await session.stop();
    await mock.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
