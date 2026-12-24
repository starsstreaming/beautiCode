import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackgroundStore } from "../dist/background-store.js";
import { ApplyTransaction } from "../dist/apply-transaction.js";
import { MediaServerController } from "../dist/media-server.js";
import { SCHEMA_ID } from "../dist/constants.js";
import { COMMIT_MARKER_NAME } from "../dist/constants.js";

function mp4Fixture(marker = "AAAA") {
  const fileTypeBox = Buffer.alloc(24);
  fileTypeBox.writeUInt32BE(fileTypeBox.length, 0);
  fileTypeBox.write("ftyp", 4, "ascii");
  fileTypeBox.write("isom", 8, "ascii");
  fileTypeBox.writeUInt32BE(512, 12);
  fileTypeBox.write("isom", 16, "ascii");
  fileTypeBox.write("mp41", 20, "ascii");
  return Buffer.concat([fileTypeBox, Buffer.from(marker, "ascii")]);
}

function pngFixture() {
  return Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
}

async function writeFixtures(dir) {
  const imagePath = path.join(dir, "src.png");
  const videoPath = path.join(dir, "src.mp4");
  await fs.writeFile(imagePath, pngFixture());
  await fs.writeFile(videoPath, mp4Fixture("VID1"));
  return { imagePath, videoPath };
}

test("background store atomic image/video/clear + generation", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-store-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();

  let m = await store.readActiveManifest();
  assert.equal(m.schema, SCHEMA_ID);
  assert.equal(m.generation, 0);
  assert.equal(m.background, null);

  m = await store.commitImport({ type: "image", imagePath });
  assert.equal(m.generation, 1);
  assert.equal(m.background?.type, "image");
  assert.ok(m.background?.image.endsWith(".png"));

  m = await store.commitImport({ type: "video", imagePath, videoPath });
  assert.equal(m.generation, 2);
  assert.equal(m.background?.type, "video");
  assert.equal(m.background?.video, "background.mp4");
  const activeVideo = await store.activeVideoPath();
  assert.ok(activeVideo && (await fs.stat(activeVideo)).isFile());

  // Video-only: reuse active poster (no imagePath).
  const video2 = path.join(fixtures, "src2.mp4");
  await fs.writeFile(video2, mp4Fixture("VID2"));
  m = await store.commitImport({ type: "video", videoPath: video2 });
  assert.equal(m.generation, 3);
  assert.equal(m.background?.type, "video");
  assert.ok(m.background?.image);

  m = await store.commitImport({ type: "clear" });
  assert.equal(m.generation, 4);
  assert.equal(m.background, null);

  // Video-only with empty active → synthetic poster.
  m = await store.commitImport({ type: "video", videoPath });
  assert.equal(m.generation, 5);
  assert.equal(m.background?.type, "video");
  assert.equal(m.background?.image, "poster.png");

  await fs.rm(root, { recursive: true, force: true });
});

test("local image and video imports keep original paths without media copies", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-local-store-"));
  try {
    const fixtures = path.join(root, "fixtures");
    await fs.mkdir(fixtures);
    const { imagePath, videoPath } = await writeFixtures(fixtures);
    // validateImageFile/validateVideoFile resolve paths via fs.realpath, which
    // on macOS expands /var -> /private/var (os.tmpdir() lives under /var).
    // Compare against the resolved paths so these assertions hold cross-platform.
    const realImagePath = await fs.realpath(imagePath);
    const realVideoPath = await fs.realpath(videoPath);
    const store = new BackgroundStore({ root: path.join(root, "data") });

    const imageManifest = await store.commitImport({
      type: "image",
      imagePath,
      source: "local",
    });
    assert.deepEqual(imageManifest.background?.source, {
      kind: "local",
      path: realImagePath,
    });
    assert.equal(imageManifest.background?.image, undefined);
    assert.equal(await store.activeImagePath(), realImagePath);
    assert.deepEqual(await fs.readdir(store.paths.activeDir), ["background.json"]);
    const savedImage = await store.saveCurrentTheme("Local image");
    const loadedImage = await store.loadSavedTheme(savedImage.id);
    assert.equal(loadedImage.input.source, "local");
    assert.equal(loadedImage.input.imagePath, realImagePath);

    const manifest = await store.commitImport({
      type: "video",
      videoPath,
      source: "local",
    });

    assert.deepEqual(manifest.background?.source, {
      kind: "local",
      path: realVideoPath,
    });
    assert.equal(manifest.background?.video, undefined);
    assert.equal(await store.activeVideoPath(), realVideoPath);
    assert.equal(await store.prepareRuntimeVideo(manifest), realVideoPath);
    assert.deepEqual(
      (await fs.readdir(store.paths.activeDir)).sort(),
      ["background.json", "poster.png"],
    );

    const saved = await store.saveCurrentTheme("Local video");
    const loaded = await store.loadSavedTheme(saved.id);
    assert.equal(loaded.input.type, "video");
    assert.equal(loaded.input.source, "local");
    assert.equal(loaded.input.videoPath, realVideoPath);
    const dataFiles = await fs.readdir(path.join(root, "data"), {
      recursive: true,
    });
    assert.equal(dataFiles.some((name) => /\.mp4$/i.test(name)), false);
    assert.equal(dataFiles.some((name) => path.basename(name) === path.basename(imagePath)), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("local MOV imports keep the original path without renaming to mp4", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-local-mov-"));
  try {
    const fixtures = path.join(root, "fixtures");
    await fs.mkdir(fixtures);
    const fileTypeBox = Buffer.alloc(20);
    fileTypeBox.writeUInt32BE(fileTypeBox.length, 0);
    fileTypeBox.write("ftyp", 4, "ascii");
    fileTypeBox.write("qt  ", 8, "ascii");
    fileTypeBox.writeUInt32BE(0, 12);
    fileTypeBox.write("qt  ", 16, "ascii");
    const videoPath = path.join(fixtures, "wallpaper.mov");
    await fs.writeFile(
      videoPath,
      Buffer.concat([fileTypeBox, Buffer.from("MOVL", "ascii")]),
    );
    const realVideoPath = await fs.realpath(videoPath);
    const store = new BackgroundStore({ root: path.join(root, "data") });
    const manifest = await store.commitImport({
      type: "video",
      videoPath,
      source: "local",
    });
    assert.equal(manifest.background?.source?.path, realVideoPath);
    assert.equal(await store.activeVideoPath(), realVideoPath);
    assert.equal(await store.prepareRuntimeVideo(manifest), realVideoPath);
    const dataFiles = await fs.readdir(path.join(root, "data"), {
      recursive: true,
    });
    assert.equal(dataFiles.some((name) => /\.mp4$/i.test(name)), false);
    assert.equal(dataFiles.some((name) => /\.mov$/i.test(name)), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("image import keeps Internal atmosphere and restores it from a saved theme", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-atmosphere-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();

  const applied = await store.commitImport({
    type: "image",
    imagePath,
    effects: { preset: "internal", rain: true, overlay: true, water: true },
  });
  assert.deepEqual(applied.background?.effects, {
    preset: "internal",
    rain: true,
    overlay: true,
    water: true,
  });

  const saved = await store.saveCurrentTheme("Internal 雨");
  await store.commitImport({ type: "image", imagePath });
  assert.equal((await store.readActiveManifest()).background?.effects, undefined);

  const loaded = await store.loadSavedTheme(saved.id);
  assert.equal(loaded.input.type, "image");
  assert.deepEqual(loaded.input.effects, {
    preset: "internal",
    rain: true,
    overlay: true,
    water: true,
  });

  const restored = await store.useSavedTheme(saved.id);
  assert.equal(restored.manifest.background?.effects?.preset, "internal");

  const clearedEffects = await store.commitImport({
    type: "image",
    imagePath,
    effects: { preset: "nope" },
  });
  assert.equal(clearedEffects.background?.effects, undefined);

  await fs.rm(root, { recursive: true, force: true });
});

test("fresh commit marker blocks reads; stale marker is ignored", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-marker-"));
  const store = new BackgroundStore({
    root,
    commitMarkerStaleMs: 60_000,
  });
  await store.init();
  const marker = path.join(store.paths.activeDir, COMMIT_MARKER_NAME);
  await fs.writeFile(marker, "busy", "utf8");
  await assert.rejects(() => store.readActiveManifest(), /commit in progress/);

  // Make it stale
  const staleStore = new BackgroundStore({
    root,
    commitMarkerStaleMs: 1,
  });
  await new Promise((r) => setTimeout(r, 5));
  const m = await staleStore.readActiveManifest();
  assert.equal(m.generation, 0);
  await fs.rm(root, { recursive: true, force: true });
});

test("snapshot cleanup cannot target the snapshots root", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-snapshot-path-"));
  const store = new BackgroundStore({ root });
  await store.init();
  await assert.rejects(
    () =>
      store.clearSnapshot({
        id: "forged",
        dir: store.paths.snapshotsDir,
        manifest: {
          schema: SCHEMA_ID,
          generation: 0,
          background: null,
          updatedAt: new Date().toISOString(),
        },
      }),
    /generated child/i,
  );
  assert.equal((await fs.stat(store.paths.snapshotsDir)).isDirectory(), true);
  await fs.rm(root, { recursive: true, force: true });
});

test("apply transaction rolls back when host verify fails", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-apply-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);

  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();
  await store.commitImport({ type: "image", imagePath });

  const applies = [];
  const host = {
    async apply(payload) {
      applies.push(payload);
    },
    async verify() {
      return { status: "fail", reason: "forced failure for test" };
    },
  };

  const image2 = path.join(fixtures, "other.png");
  await fs.writeFile(image2, pngFixture());

  const media = new MediaServerController();
  const tx = new ApplyTransaction({
    store,
    media,
    host,
    offline: false,
  });

  const result = await tx.run({ type: "image", imagePath: image2 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.rolledBack, true);

  // Active should still be generation-bumped restore of original image type
  const active = await store.readActiveManifest();
  assert.equal(active.background?.type, "image");
  // apply called for new + restore
  assert.ok(applies.length >= 2);
  // Codex CSP requires data: image; loopback URL is optional secondary.
  assert.match(applies[0].imageDataUrl ?? "", /^data:image\//);
  assert.ok(
    !applies[0].imageUrl ||
      applies[0].imageUrl.startsWith("http://127.0.0.1:"),
  );

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("apply transaction rolls back when readiness never becomes conclusive", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-inconclusive-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();

  let applyCount = 0;
  const host = {
    async apply() {
      applyCount += 1;
    },
    async verify() {
      return { status: "inconclusive", reason: "image still decoding" };
    },
  };
  const media = new MediaServerController();
  const tx = new ApplyTransaction({
    store,
    media,
    host,
    verifyDeadlineMs: 10,
  });

  const result = await tx.run({ type: "image", imagePath });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rolledBack, true);
    assert.match(result.error, /inconclusive|decoding/i);
  }
  assert.equal((await store.readActiveManifest()).background, null);
  assert.ok(applyCount >= 2);

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("apply transaction offline success path", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-off-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  const media = new MediaServerController();
  const tx = new ApplyTransaction({ store, media, offline: true });

  const r1 = await tx.run({ type: "image", imagePath, source: "local" });
  assert.equal(r1.ok, true);
  if (r1.ok) {
    assert.equal(r1.mode, "image");
    assert.equal(r1.sourceMode, "local");
    assert.equal(typeof r1.timings?.totalMs, "number");
    assert.equal(typeof r1.timings?.phases.commitImport, "number");
    assert.equal(typeof r1.timings?.phases.stageMedia, "number");
  }

  const r2 = await tx.run({ type: "video", videoPath });
  assert.equal(r2.ok, true);
  if (r2.ok) {
    assert.equal(r2.mode, "video");
    assert.equal(r2.sourceMode, "managed");
  }
  assert.ok(media.activeVideo?.url.startsWith("http://127.0.0.1:"));
  assert.ok(media.activeImage?.srcUrl.includes("?t="));
  // Staged paths come back canonicalised (validate → realpath), while
  // `store.paths` keeps the logical root, so canonicalise before comparing.
  const canonicalRuntimeDir = await fs.realpath(store.paths.runtimeMediaDir);
  assert.ok(
    path.resolve(media.activeVideo.filePath).startsWith(
      `${path.resolve(canonicalRuntimeDir)}${path.sep}`,
    ),
  );
  assert.ok(
    !path.resolve(media.activeVideo.filePath).startsWith(
      `${path.resolve(store.paths.activeDir)}${path.sep}`,
    ),
  );

  const r3 = await tx.run({ type: "clear" });
  assert.equal(r3.ok, true);
  assert.equal(media.activeImage, null);
  assert.equal(media.activeVideo, null);
  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("apply transaction rolls back active media and finalized theme together", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-finalize-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  const media = new MediaServerController();
  const tx = new ApplyTransaction({ store, media, offline: true });

  assert.equal((await tx.run({ type: "image", imagePath })).ok, true);
  let savedTheme = null;
  const result = await tx.run(
    { type: "video", videoPath, source: "local" },
    {
      beforeFinalize: async () => {
        savedTheme = await store.saveCurrentTheme("must roll back");
        throw new Error("theme finalize failed");
      },
      onRollback: async () => {
        if (savedTheme) await store.deleteSavedTheme(savedTheme.id);
      },
    },
  );

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rolledBack, true);
    assert.match(result.error, /finalize failed/);
  }
  assert.equal((await store.readActiveManifest()).background?.type, "image");
  assert.deepEqual(await store.listSavedThemes(), []);

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("theme quota failure rolls the applied background back", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-finalize-quota-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({
    root: path.join(root, "data"),
    maxSavedThemes: 0,
  });
  const media = new MediaServerController();
  const tx = new ApplyTransaction({ store, media, offline: true });

  const result = await tx.run(
    { type: "image", imagePath, source: "local" },
    { beforeFinalize: () => store.saveCurrentTheme("quota") },
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rolledBack, true);
    assert.match(result.error, /limit reached/i);
  }
  assert.equal((await store.readActiveManifest()).background, null);
  assert.deepEqual(await store.listSavedThemes(), []);

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("live video payload uses a detached runtime copy outside active", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-video-runtime-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  const payloads = [];
  const host = {
    async apply(payload) {
      payloads.push(payload);
    },
    async verify() {
      return { status: "pass", reason: "ok" };
    },
  };
  const media = new MediaServerController({ enabled: false });
  const tx = new ApplyTransaction({ store, media, host });

  const videoResult = await tx.run({ type: "video", imagePath, videoPath });
  assert.equal(videoResult.ok, true);
  const runtimePath = payloads.at(-1)?.video?.localPath;
  assert.equal(typeof runtimePath, "string");
  assert.ok(
    path.resolve(runtimePath).startsWith(
      `${path.resolve(store.paths.runtimeMediaDir)}${path.sep}`,
    ),
  );
  assert.ok(
    !path.resolve(runtimePath).startsWith(
      `${path.resolve(store.paths.activeDir)}${path.sep}`,
    ),
  );
  assert.deepEqual(await fs.readFile(runtimePath), await fs.readFile(videoPath));

  // The next active-directory promotion no longer depends on the renderer
  // releasing its video file immediately.
  const runtimeHandle = await fs.open(runtimePath, "r");
  try {
    const imageResult = await tx.run({ type: "image", imagePath });
    assert.equal(imageResult.ok, true);
  } finally {
    await runtimeHandle.close();
  }

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("apply transaction retries one cold first-frame verify failure for video", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-retry-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();

  const applies = [];
  let verifyCalls = 0;
  const host = {
    async apply(payload) {
      applies.push(payload);
    },
    async verify() {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        return {
          status: "fail",
          reason:
            "等待视频首帧超时；mediaError=none；readyState=0；networkState=0",
        };
      }
      return { status: "pass", reason: "acknowledged" };
    },
  };
  const media = new MediaServerController();
  const tx = new ApplyTransaction({ store, media, host });

  const result = await tx.run({ type: "video", imagePath, videoPath });
  assert.equal(result.ok, true);
  assert.equal(verifyCalls, 2);
  // First apply for the stalled cold attempt, second for the warmed retry.
  assert.equal(applies.length, 2);
  assert.equal(applies[0].generation, applies[1].generation);
  assert.ok(result.ok && "rendererVerifyRetry" in result.timings.phases);
  assert.ok("hostApplyRetry" in result.timings.phases);

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("apply transaction does not retry non-warmup video verify failures", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-noretry-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();
  await store.commitImport({ type: "image", imagePath });

  const applies = [];
  const verifyGenerations = [];
  const host = {
    async apply(payload) {
      applies.push(payload);
    },
    async verify(expected) {
      verifyGenerations.push(expected.generation);
      return {
        status: "fail",
        reason: "MP4 加载或解码失败；mediaError=MEDIA_ERR_DECODE",
      };
    },
  };
  const media = new MediaServerController();
  const tx = new ApplyTransaction({ store, media, host });

  const result = await tx.run({ type: "video", imagePath, videoPath });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.rolledBack, true);
  // The rollback restore performs its own verify, so count per generation:
  // the failed new generation must be verified exactly once (no retry).
  const newGeneration = result.ok ? null : applies[0].generation;
  assert.equal(
    verifyGenerations.filter((generation) => generation === newGeneration)
      .length,
    1,
  );
  assert.ok(!("rendererVerifyRetry" in result.timings.phases));
  assert.match(result.error, /Live verify did not pass \(fail\)/);
  assert.match(result.error, /事务阶段=.+rendererVerify=/);
  // Two applies: the failed attempt plus the rollback restore, no retry.
  assert.equal(applies.length, 2);
  assert.notEqual(applies[0].generation, applies[1].generation);

  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("busy mutex rejects concurrent apply", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-busy-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const host = {
    async apply() {
      await gate;
    },
    async verify() {
      return { status: "pass", reason: "ok" };
    },
  };
  const media = new MediaServerController();
  const tx = new ApplyTransaction({
    store,
    media,
    host,
  });
  const p1 = tx.run({ type: "image", imagePath });
  // give p1 time to set busy
  await new Promise((r) => setTimeout(r, 20));
  const p2 = await tx.run({ type: "image", imagePath });
  assert.equal(p2.ok, false);
  if (!p2.ok) assert.match(p2.error, /already in progress/);
  release();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  await media.close();
  await fs.rm(root, { recursive: true, force: true });
});

test("save/list/use theme keeps Chinese display name and ASCII id", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-theme-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();
  await store.commitImport({ type: "video", imagePath, videoPath });

  const saved = await store.saveCurrentTheme("图片-测试主题");
  assert.equal(saved.name, "图片-测试主题");
  assert.match(saved.id, /^theme-[a-z0-9]+-[a-z0-9]+$/i);
  assert.equal(saved.type, "video");

  const listed = await store.listSavedThemes();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, saved.id);
  assert.equal(listed[0].name, "图片-测试主题");

  // Switch away then restore by ASCII folder id.
  await store.commitImport({ type: "image", imagePath });
  const restoredPack = await store.useSavedTheme(saved.id);
  const restored = restoredPack.manifest;
  assert.equal(restored.background?.type, "video");
  assert.ok(restored.generation >= 2);

  // Legacy non-ASCII directory still restorable via folder name.
  const legacyDir = path.join(store.paths.savedDir, "图片-legacy-ms4r2o0n");
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.copyFile(
    path.join(store.paths.activeDir, restored.background.image),
    path.join(legacyDir, restored.background.image),
  );
  await fs.copyFile(
    path.join(store.paths.activeDir, restored.background.video),
    path.join(legacyDir, restored.background.video),
  );
  await fs.writeFile(
    path.join(legacyDir, "background.json"),
    JSON.stringify(
      {
        schema: SCHEMA_ID,
        generation: 0,
        background: {
          type: "video",
          image: restored.background.image,
          video: restored.background.video,
        },
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(
    path.join(legacyDir, "theme.json"),
    JSON.stringify(
      {
        id: "mojibake-not-folder",
        name: "旧主题",
        type: "video",
        savedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
  const listed2 = await store.listSavedThemes();
  const legacy = listed2.find((t) => t.name === "旧主题");
  assert.ok(legacy);
  assert.equal(legacy.id, "图片-legacy-ms4r2o0n");
  const usedLegacy = await store.useSavedTheme(legacy.id);
  assert.equal(usedLegacy.manifest.background?.type, "video");

  await fs.rm(root, { recursive: true, force: true });
});

test("skin-center provenance survives active and saved-theme round trips", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-theme-provenance-"));
  try {
    const fixtures = path.join(root, "fixtures");
    await fs.mkdir(fixtures);
    const { imagePath } = await writeFixtures(fixtures);
    const store = new BackgroundStore({ root: path.join(root, "data") });
    const provenance = {
      source: "hnnulwh",
      sourceSkinId: "skin-1c4966b620dd6227",
      sourceVersion: "updatedAt:2026-09-16T12:02:11.457Z",
    };
    const active = await store.commitImport({ type: "image", imagePath, provenance });
    assert.deepEqual(active.background?.provenance, provenance);

    const saved = await store.saveCurrentTheme("室内");
    assert.deepEqual(saved.provenance, provenance);
    assert.deepEqual((await store.listSavedThemes())[0].provenance, provenance);

    await store.commitImport({ type: "clear" });
    const restored = await store.useSavedTheme(saved.id);
    assert.deepEqual(restored.manifest.background?.provenance, provenance);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video theme progress is bound per theme and invalid becomes null", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-theme-pos-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();
  await store.commitImport({ type: "video", imagePath, videoPath });

  const saved = await store.saveCurrentTheme("进度主题", {
    videoPositionSec: 12.3456,
  });
  assert.equal(saved.videoPositionSec, 12.346);

  const listed = await store.listSavedThemes();
  assert.equal(listed[0].videoPositionSec, 12.346);

  const updated = await store.updateSavedThemeVideoPosition(saved.id, 30.1);
  assert.equal(updated.ok, true);
  assert.equal(updated.positionSec, 30.1);

  // Identical rounded value skips rewrite but still ok.
  const same = await store.updateSavedThemeVideoPosition(saved.id, 30.1);
  assert.equal(same.ok, true);
  assert.equal(same.positionSec, 30.1);

  const bad = await store.updateSavedThemeVideoPosition(saved.id, -3);
  assert.equal(bad.ok, false);

  const pack = await store.useSavedTheme(saved.id);
  assert.equal(pack.manifest.background?.type, "video");
  assert.equal(pack.videoPositionSec, 30.1);

  // Image theme: no position field.
  await store.commitImport({ type: "image", imagePath });
  const imgTheme = await store.saveCurrentTheme("仅图片", {
    videoPositionSec: 9,
  });
  assert.equal(imgTheme.videoPositionSec, undefined);
  const imgUpdate = await store.updateSavedThemeVideoPosition(imgTheme.id, 5);
  assert.equal(imgUpdate.ok, false);

  await fs.rm(root, { recursive: true, force: true });
});

test("playback from a stale window cannot replace a newer position or generation", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-progress-windows-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { imagePath, videoPath } = await writeFixtures(root);
  const options = { root: path.join(root, "data") };
  const first = new BackgroundStore(options);
  const second = new BackgroundStore(options);
  const { generation } = await first.commitImport({ type: "video", imagePath, videoPath });
  const { id } = await first.saveCurrentTheme("shared");
  const guard = { expectedGeneration: generation };
  assert.equal((await second.updateSavedThemeVideoPosition(id, 35, guard)).ok, true);
  const late = await first.updateSavedThemeVideoPosition(id, 90, { ...guard, sampledAt: 1 });
  assert.equal(late.stale, "sample");
  assert.equal(await second.getSavedThemeVideoPosition(id), 35);

  // A later sample that revisits the same position must still advance ownership.
  const sampledAt = Date.now() + 10;
  assert.equal((await second.updateSavedThemeVideoPosition(id, 35, { ...guard, sampledAt })).ok, true);
  const older = await first.updateSavedThemeVideoPosition(id, 40, { ...guard, sampledAt: sampledAt - 1 });
  assert.equal(older.stale, "sample");
  assert.equal(await second.getSavedThemeVideoPosition(id), 35);

  // Reselecting the same video creates a new owner, even after an intentional seek back.
  const { manifest } = await second.useSavedTheme(id);
  const current = { expectedGeneration: manifest.generation };
  assert.equal((await second.updateSavedThemeVideoPosition(id, 0, current)).ok, true);
  const stale = await first.updateSavedThemeVideoPosition(id, 67, guard);
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, "generation");
  assert.equal(await second.getSavedThemeVideoPosition(id), 0);
  assert.equal((await first.updateSavedThemeVideoPosition(id, 9)).ok, true);
});

test("store lease blocks a second BackgroundStore instance", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-store-lock-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const dataRoot = path.join(root, "data");
  const first = new BackgroundStore({ root: dataRoot });
  const second = new BackgroundStore({ root: dataRoot });
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const held = first.withExclusiveMutation(async () => gate);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(
    () => second.commitImport({ type: "image", imagePath }),
    /store mutation.*pid/i,
  );
  releaseGate();
  await held;
  const committed = await second.commitImport({ type: "image", imagePath });
  assert.equal(committed.background?.type, "image");
  await fs.rm(root, { recursive: true, force: true });
});

test("stale directory-swap journal recovers a complete next generation", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-recover-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const dataRoot = path.join(root, "data");
  const store = new BackgroundStore({
    root: dataRoot,
    commitMarkerStaleMs: 1,
  });
  const first = await store.commitImport({ type: "image", imagePath });

  const nextName = "tx-crash-fixture";
  const backupName = "active-backup-crash-fixture";
  const nextDir = path.join(store.paths.stagingDir, nextName);
  const backupDir = path.join(dataRoot, backupName);
  await fs.mkdir(nextDir, { recursive: true });
  await fs.copyFile(
    path.join(store.paths.activeDir, first.background.image),
    path.join(nextDir, first.background.image),
  );
  await fs.writeFile(
    path.join(nextDir, "background.json"),
    `${JSON.stringify(
      {
        ...first,
        generation: first.generation + 1,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await fs.rename(store.paths.activeDir, backupDir);
  await fs.writeFile(
    path.join(dataRoot, ".beauticode-commit.json"),
    `${JSON.stringify(
      {
        version: 1,
        phase: "old-moved",
        nextDir: nextName,
        backupDir: backupName,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dataRoot, COMMIT_MARKER_NAME),
    "crashed",
    "utf8",
  );
  await new Promise((resolve) => setTimeout(resolve, 5));

  const recovered = await new BackgroundStore({
    root: dataRoot,
    commitMarkerStaleMs: 1,
  }).readActiveManifest();
  assert.equal(recovered.generation, first.generation + 1);
  await assert.rejects(() => fs.access(backupDir));
  await assert.rejects(() =>
    fs.access(path.join(dataRoot, ".beauticode-commit.json")),
  );
  await fs.rm(root, { recursive: true, force: true });
});

test("data root ownership refuses an unrelated non-empty directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-root-owner-"));
  const unrelated = path.join(root, "project");
  await fs.mkdir(unrelated);
  const keep = path.join(unrelated, "important.txt");
  await fs.writeFile(keep, "keep", "utf8");

  const store = new BackgroundStore({ root: unrelated });
  await assert.rejects(() => store.init(), /Refusing to adopt a non-empty/i);
  assert.equal(await fs.readFile(keep, "utf8"), "keep");
  await assert.rejects(() => fs.access(path.join(unrelated, "active")));

  await fs.rm(root, { recursive: true, force: true });
});

test("data root ownership adopts a valid legacy active manifest", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-root-legacy-"));
  const active = path.join(root, "active");
  await fs.mkdir(active);
  await fs.writeFile(
    path.join(active, "background.json"),
    `${JSON.stringify({
      schema: SCHEMA_ID,
      generation: 0,
      background: null,
      updatedAt: new Date().toISOString(),
    })}\n`,
    "utf8",
  );

  const store = new BackgroundStore({ root });
  assert.equal((await store.readActiveManifest()).generation, 0);
  const marker = JSON.parse(
    await fs.readFile(path.join(root, ".beauticode-root.json"), "utf8"),
  );
  assert.equal(marker.schema, "beauticode.data-root/v1");

  await fs.rm(root, { recursive: true, force: true });
});

test("data root tolerates launcher logs created before the ownership marker", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-root-log-"));
  await fs.writeFile(path.join(root, "engine-launcher.log"), "old launcher\n", "utf8");
  await fs.mkdir(path.join(root, "logs"));
  await fs.writeFile(path.join(root, "logs", "tray.log"), "old tray\n", "utf8");

  const store = new BackgroundStore({ root });
  const manifest = await store.readActiveManifest();
  assert.equal(manifest.background, null);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(root, ".beauticode-root.json"), "utf8")).schema,
    "beauticode.data-root/v1",
  );

  await fs.rm(root, { recursive: true, force: true });
});

test("saved theme quota and deletion are enforced", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-theme-quota-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({
    root: path.join(root, "data"),
    maxSavedThemes: 1,
  });
  await store.commitImport({ type: "image", imagePath });

  const first = await store.saveCurrentTheme("first");
  await assert.rejects(
    () => store.saveCurrentTheme("second"),
    /limit reached/i,
  );
  assert.equal(await store.deleteSavedTheme(first.id), true);
  assert.equal(await store.deleteSavedTheme(first.id), false);
  const second = await store.saveCurrentTheme("second");
  assert.equal((await store.listSavedThemes())[0].id, second.id);
  await assert.rejects(
    () => store.deleteSavedTheme("../active"),
    /invalid saved theme id/i,
  );

  await fs.rm(root, { recursive: true, force: true });
});

test("bundled 画窗 stays in the saved list and cannot be deleted", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-bundled-theme-"));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({
    root: path.join(root, "data"),
    maxSavedThemes: 1,
    bundledThemes: [
      {
        id: "builtin-gallery",
        name: "画窗",
        imagePath,
        effects: { preset: "gallery", rain: true, overlay: true, water: true },
      },
    ],
  });
  await store.init();

  const listed = await store.listSavedThemes();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "builtin-gallery");
  assert.equal(listed[0].name, "画窗");
  assert.equal(listed[0].bundled, true);

  const loaded = await store.loadSavedTheme("builtin-gallery");
  assert.equal(loaded.input.type, "image");
  assert.equal(loaded.input.imagePath, imagePath);
  assert.equal(loaded.input.effects?.preset, "gallery");

  await assert.rejects(
    () => store.deleteSavedTheme("builtin-gallery"),
    /cannot be deleted/i,
  );
  assert.equal((await store.listSavedThemes())[0].id, "builtin-gallery");

  await store.commitImport({ type: "image", imagePath });
  const userTheme = await store.saveCurrentTheme("用户图");
  await assert.rejects(() => store.saveCurrentTheme("再来一张"), /limit reached/i);

  const listed2 = await store.listSavedThemes();
  assert.equal(listed2.length, 2);
  assert.equal(listed2[0].id, "builtin-gallery");
  assert.equal(listed2[1].id, userTheme.id);

  await fs.rm(root, { recursive: true, force: true });
});

test("snapshot cleans up snap-* on non-ENOENT copy failure and supports partial active rollback", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-partial-snap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.init();

  // EIO on active managed media must not be swallowed and must leave no snap-* dir.
  await store.commitImport({ type: "video", imagePath, videoPath });
  const activeVideo = await store.activeVideoPath();
  const activePoster = await store.activeImagePath();
  const posterBytes = await fs.readFile(activePoster);
  const realCopyFile = fs.copyFile;
  const eio = Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  const copyMock = t.mock.method(fs, "copyFile", (src, dst, ...rest) => {
    if (String(src) === activeVideo) return Promise.reject(eio);
    return realCopyFile.call(fs, src, dst, ...rest);
  });
  await assert.rejects(() => store.snapshot(), /EIO/);
  copyMock.mock.restore();
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);

  // Confirmed ENOENT on active managed video degrades safely and rolls back readable poster + manifest.
  await fs.unlink(activeVideo);
  const media = new MediaServerController();
  t.after(() => media.close());
  const host = {
    async apply() {},
    async verify() {
      return { status: "fail", reason: "rejected" };
    },
  };
  const tx = new ApplyTransaction({ store, media, host });
  const failed = await tx.run({ type: "image", imagePath });
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.deepEqual(await fs.readdir(store.paths.snapshotsDir), []);

  const afterRollback = await store.readActiveManifest();
  assert.equal(afterRollback.background?.type, "video");
  assert.deepEqual(await fs.readFile(await store.activeImagePath()), posterBytes);
  await assert.rejects(fs.lstat(await store.activeVideoPath()), { code: "ENOENT" });
});

test("only files absent at snapshot time may be missing on rollback", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-poster-snap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fixtures = path.join(root, "fixtures");
  await fs.mkdir(fixtures);
  const { imagePath, videoPath } = await writeFixtures(fixtures);
  const store = new BackgroundStore({ root: path.join(root, "data") });
  await store.commitImport({ type: "video", imagePath, videoPath });
  const poster = await store.activeImagePath();
  const originalVideo = await fs.readFile(await store.activeVideoPath());
  await fs.unlink(poster);
  const partial = await store.snapshot();
  assert.deepEqual(partial.missingManagedFiles, [path.basename(poster)]);
  await store.commitImport({ type: "image", imagePath });
  await store.restoreSnapshot(partial);
  assert.deepEqual(await fs.readFile(await store.activeVideoPath()), originalVideo);
  await assert.rejects(fs.stat(await store.activeImagePath()), { code: "ENOENT" });
  await store.clearSnapshot(partial);

  await store.commitImport({ type: "video", imagePath, videoPath });
  const complete = await store.snapshot();
  await fs.unlink(path.join(complete.dir, path.basename(await store.activeVideoPath())));
  await store.commitImport({ type: "image", imagePath });
  await assert.rejects(store.restoreSnapshot(complete), { code: "ENOENT" });
  assert.equal((await store.readActiveManifest()).background.type, "image");
  await store.clearSnapshot(complete);
});
