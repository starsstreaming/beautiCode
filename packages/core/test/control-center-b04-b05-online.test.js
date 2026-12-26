import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  OnlineSkinInstallError,
  SKIN_CENTER_ORIGIN,
  createControlCenterBackend,
  createSerialTaskQueue,
  installApprovedSkinToStateHost,
  listApprovedSkins,
  markNotCommittedError,
  reconcilePendingOnlineInstalls,
} from "../dist/index.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const VALID_PNG_V2 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "62".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

// Minimal valid MP4 box stream (ftyp + moov + mdat) passing validateVideoFile magic checks.
const VALID_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypisom", "ascii"),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from("isommp41", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x08]),
  Buffer.from("moov", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x10]),
  Buffer.from("mdat", "ascii"),
  Buffer.alloc(8, 0x00),
]);

function makeMockFetch({ delayMs = 0, failMedia = false, pngBytes = VALID_PNG } = {}) {
  const urls = [];
  const skins = {
    "skin-12345678": {
      id: "skin-12345678",
      name: "樱花物语",
      type: "image",
      status: "approved",
      source: "hnnulwh",
      sourceSkinId: "skin-12345678",
      sourceVersion: "v1",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    "skin-87654321": {
      id: "skin-87654321",
      name: "极光动态",
      type: "video",
      status: "approved",
      source: "hnnulwh",
      sourceSkinId: "skin-87654321",
      sourceVersion: "v2",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
  };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    urls.push(url);
    if (init.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    const parsed = new URL(url);
    const makeResp = (body, headers, status = 200) => {
      const resp = new Response(body, { status, headers });
      Object.defineProperty(resp, "url", { value: url });
      return resp;
    };
    if (parsed.pathname === "/api/catalog") {
      return makeResp(JSON.stringify({ skins: Object.values(skins) }), { "content-type": "application/json" });
    }
    const metaMatch = /^\/api\/skins\/(skin-[a-z0-9]+)$/.exec(parsed.pathname);
    if (metaMatch && skins[metaMatch[1]]) {
      return makeResp(JSON.stringify({ skin: skins[metaMatch[1]] }), { "content-type": "application/json" });
    }
    const assetMatch = /^\/api\/skins\/(skin-[a-z0-9]+)\/(image|video)$/.exec(parsed.pathname);
    if (assetMatch) {
      if (failMedia) return makeResp("err", { "content-type": "text/plain" }, 502);
      const part = assetMatch[2];
      return makeResp(
        part === "video" ? VALID_MP4 : pngBytes,
        { "content-type": part === "video" ? "video/mp4" : "image/png" },
      );
    }
    return makeResp("not found", { "content-type": "text/plain" }, 404);
  };
  return { fetchImpl, urls, skins };
}

test("B05: online-catalog forwards q & type inside options.query across all hosts (ASCII, Chinese, empty, type switch, cancel)", async () => {
  const { fetchImpl, urls } = makeMockFetch();
  const backend = createControlCenterBackend({
    host: "workbuddy",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    onlineCatalog: async (query, signal) => {
      const skins = await listApprovedSkins({ query, signal, fetchImpl });
      return { ok: true, skins, url: SKIN_CENTER_ORIGIN };
    },
    onlineInstall: async () => ({ ok: true }),
  });

  // 1) q="flower" + type="image"
  const r1 = await backend.handle({ action: "online-catalog", payload: { q: "flower", type: "image" } });
  assert.equal(r1.ok, true);
  assert.equal(r1.canInstall, true);
  const u1 = new URL(urls[0]);
  assert.equal(u1.searchParams.get("q"), "flower");
  assert.equal(u1.searchParams.get("type"), "image");

  // 2) Chinese query + type="video"
  const r2 = await backend.handle({ action: "online-catalog", payload: { q: "樱花", type: "video" } });
  assert.equal(r2.ok, true);
  const u2 = new URL(urls[1]);
  assert.equal(u2.searchParams.get("q"), "樱花");
  assert.equal(u2.searchParams.get("type"), "video");

  // 3) Empty query & cleared type
  const r3 = await backend.handle({ action: "online-catalog", payload: { q: "   ", type: "" } });
  assert.equal(r3.ok, true);
  const u3 = new URL(urls[2]);
  assert.equal(u3.searchParams.has("q"), false);
  assert.equal(u3.searchParams.has("type"), false);

  // 4) Cancelled signal rejects cleanly
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => listApprovedSkins({ query: { q: "flower" }, signal: ac.signal, fetchImpl }));

  // 5) Verify none of the 5 host runners/adapters use the broken `{ ...query, signal }` spread!
  for (const rel of [
    "scripts/wb-cdp-runner.mjs",
    "scripts/desktop-cdp-runner.mjs",
    "integrations/deepseek-harness/ui-host.mjs",
  ]) {
    const src = await fsp.readFile(path.join(repoRoot, rel), "utf8");
    assert.equal(src.includes("listApprovedSkins({ ...query"), false, `${rel} must not spread query`);
    assert.match(src, /listApprovedSkins\(\{\s*query,\s*signal\s*\}\)/, `${rel} must pass { query, signal }`);
    assert.match(src, /onlineInstall:\s*async/, `${rel} must wire onlineInstall`);
  }
});

test("B04: installApprovedSkinToStateHost handles image, video, provenance, failure rollback, cancel, timeout & preserves previous background across state hosts", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-state-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  for (const host of ["workbuddy", "cursor", "doubao", "doubaowork"]) {
    const hostDir = path.join(dir, host);
    const applied = [];
    const { fetchImpl } = makeMockFetch();

    const backend = createControlCenterBackend({
      host,
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: async (skinId, signal) => {
        const res = await installApprovedSkinToStateHost({
          skinId,
          dataDir: hostDir,
          hostLabel: host,
          fetchImpl,
          signal,
          apply: async (sel) => {
            applied.push(sel);
          },
        });
        return { ok: true, message: res.message };
      },
    });

    // Image skin install
    const imgRes = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    assert.equal(imgRes.ok, true, `${host} image install must succeed`);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].provenance.source, "hnnulwh");
    assert.equal(applied[0].provenance.sourceSkinId, "skin-12345678");
    assert.equal(fs.existsSync(applied[0].file), true);

    // Video skin install
    const vidRes = await backend.handle({ action: "online-install", payload: { id: "skin-87654321" } });
    assert.equal(vidRes.ok, true, `${host} video install must succeed`);
    assert.equal(applied.length, 2);
    assert.equal(path.extname(applied[1].file), ".mp4");
    assert.equal(fs.existsSync(applied[1].file), true);

    // Verify tmp/gallery cleaned up
    const tmpEntries = await fsp.readdir(path.join(hostDir, "tmp", "gallery")).catch(() => []);
    assert.deepEqual(tmpEntries, [], `${host} tmp/gallery must be cleaned`);
  }

  // Failure rollback (split into confirmed-not-committed vs unconfirmed unknown exception):
  // (a) Confirmed-not-committed error during apply -> removes newly placed file & restores previous bytes cleanly.
  const rbDir = path.join(dir, "rollback");
  const themesDir = path.join(rbDir, "themes");
  await fsp.mkdir(themesDir, { recursive: true });
  const prevFile = path.join(themesDir, "skin-12345678.png");
  const prevMarker = Buffer.from("ORIGINAL_PREVIOUS_BACKGROUND_BYTES");
  await fsp.writeFile(prevFile, prevMarker);
  const { fetchImpl: okFetch } = makeMockFetch();
  await assert.rejects(
    () =>
      installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir: rbDir,
        fetchImpl: okFetch,
        apply: async () => {
          throw markNotCommittedError(new Error("renderer apply failed"));
        },
      }),
    (err) => err instanceof OnlineSkinInstallError && err.rolledBack === true && err.commitState === "confirmed-rolled-back",
  );
  assert.deepEqual(await fsp.readFile(prevFile), prevMarker, "previous background file must be restored after confirmed non-commit apply failure");

  // (b) Unconfirmed unknown error after dispatch (original plain Error("renderer apply failed") input):
  //     renderer may already have selected the file -> MUST preserve new file + backup + journal and report unknown-pending (rolledBack=false)!
  const rbUnknownDir = path.join(dir, "rollback-unknown");
  const rbUnknownThemes = path.join(rbUnknownDir, "themes");
  await fsp.mkdir(rbUnknownThemes, { recursive: true });
  const rbUnknownFile = path.join(rbUnknownThemes, "skin-12345678.png");
  await fsp.writeFile(rbUnknownFile, prevMarker);
  let unknownSelected = null;
  await assert.rejects(
    () =>
      installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir: rbUnknownDir,
        fetchImpl: okFetch,
        apply: async ({ file }) => {
          unknownSelected = file;
          throw new Error("renderer apply failed");
        },
      }),
    (err) =>
      err instanceof OnlineSkinInstallError &&
      err.phase === "apply-unknown" &&
      err.commitState === "unknown-pending" &&
      err.rolledBack === false &&
      err.pendingVerify === true &&
      err.recoveryPending === true &&
      Boolean(err.backupPath && fs.existsSync(err.backupPath)),
  );
  assert.equal(unknownSelected, rbUnknownFile);
  assert.deepEqual(await fsp.readFile(rbUnknownFile), VALID_PNG, "unconfirmed apply error must preserve new file so renderer selection is not broken");
  const unknownEntries = await fsp.readdir(rbUnknownThemes);
  assert.ok(unknownEntries.some((n) => n.includes(".previous-")), "old bytes must be preserved in backup");
  assert.ok(unknownEntries.includes(".online-install-journal.json"), "pending reconciliation journal must be recorded");

  // Media HTTP failure preserves previous background
  const { fetchImpl: failFetch } = makeMockFetch({ failMedia: true });
  await assert.rejects(() =>
    installApprovedSkinToStateHost({
      skinId: "skin-12345678",
      dataDir: rbDir,
      fetchImpl: failFetch,
      apply: async () => {},
    }),
  );
  assert.deepEqual(await fsp.readFile(prevFile), prevMarker);

  // Cancel & timeout via ControlCenterBackend
  const { fetchImpl: slowFetch } = makeMockFetch({ delayMs: 500 });
  const slowBackend = createControlCenterBackend({
    host: "cursor",
    onlineInstallTimeoutMs: 40,
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    onlineInstall: async (skinId, signal) => {
      const res = await installApprovedSkinToStateHost({
        skinId,
        dataDir: rbDir,
        fetchImpl: slowFetch,
        signal,
        apply: async () => {},
      });
      return { ok: true, message: res.message };
    },
  });
  const timedOut = await slowBackend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
  assert.equal(timedOut.ok, false);
  assert.match(String(timedOut.error), /超时|原背景保持不变/);
  assert.deepEqual(await fsp.readFile(prevFile), prevMarker);

  // Adapter without onlineInstall explicitly sets canInstall: false
  const noInstall = createControlCenterBackend({
    host: "workbuddy",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    onlineCatalog: async () => ({ ok: true, skins: [], url: SKIN_CENTER_ORIGIN }),
  });
  const catNoInstall = await noInstall.handle({ action: "online-catalog", payload: {} });
  assert.equal(catNoInstall.canInstall, false);
});

test("B04 rework: ownership state machine preserves pre-existing files across every failure stage and never falsely reports unchanged after committed apply", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-rework-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const prevMarker = Buffer.from("USER_EXISTING_WALLPAPER_BYTES_V1");

  const seedExisting = async (sub) => {
    const dataDir = path.join(dir, sub);
    const themesDir = path.join(dataDir, "themes");
    await fsp.mkdir(themesDir, { recursive: true });
    const prevFile = path.join(themesDir, "skin-12345678.png");
    await fsp.writeFile(prevFile, prevMarker);
    return { dataDir, themesDir, prevFile };
  };

  // 1. Codex counterexample A: disconnect BEFORE backup (isCurrent returns false on 3rd check, right after download and before backup rename).
  {
    const { dataDir, prevFile } = await seedExisting("disconnect-before-backup");
    const { fetchImpl } = makeMockFetch();
    let checks = 0;
    let applyCalled = 0;
    await assert.rejects(
      () => installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir,
        fetchImpl,
        isCurrent: () => {
          checks += 1;
          return checks < 3;
        },
        apply: async () => { applyCalled += 1; },
      }),
      (err) => err instanceof OnlineSkinInstallError && err.phase === "backup" && err.applied === false && err.rolledBack === true,
    );
    assert.equal(applyCalled, 0);
    assert.deepEqual(await fsp.readFile(prevFile), prevMarker, "old file MUST remain byte-identical when disconnected before backup");
  }

  // 2. Codex counterexample B: backup rename throws EBUSY -> old file MUST remain untouched and NOT deleted!
  {
    const { dataDir, prevFile } = await seedExisting("backup-ebusy");
    const { fetchImpl } = makeMockFetch();
    let applyCalled = 0;
    await assert.rejects(
      () => installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir,
        fetchImpl,
        fsOps: {
          rename: async () => {
            const err = new Error("EBUSY: resource busy or locked");
            err.code = "EBUSY";
            throw err;
          },
        },
        apply: async () => { applyCalled += 1; },
      }),
      (err) => err instanceof OnlineSkinInstallError && err.phase === "backup" && err.applied === false,
    );
    assert.equal(applyCalled, 0);
    assert.deepEqual(await fsp.readFile(prevFile), prevMarker, "old file MUST NOT be deleted when backup rename throws EBUSY");
  }

  // 3. Replace rename fails AFTER backup succeeded -> backup MUST be restored to original path and bytes intact!
  {
    const { dataDir, prevFile, themesDir } = await seedExisting("replace-fails");
    const { fetchImpl } = makeMockFetch();
    let renameCalls = 0;
    await assert.rejects(
      () => installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir,
        fetchImpl,
        fsOps: {
          rename: async (from, to) => {
            renameCalls += 1;
            if (renameCalls === 2) {
              const err = new Error("EXDEV: cross-device link not permitted");
              err.code = "EXDEV";
              throw err;
            }
            return fsp.rename(from, to);
          },
        },
        apply: async () => { assert.fail("apply must not run when replace failed"); },
      }),
      (err) => err instanceof OnlineSkinInstallError && err.phase === "replace" && err.applied === false && err.rolledBack === true,
    );
    assert.deepEqual(await fsp.readFile(prevFile), prevMarker);
    assert.deepEqual(await fsp.readdir(themesDir), ["skin-12345678.png"]);
  }

  // 4. Restore rename fails after apply error -> backup MUST be preserved (NOT deleted in finally) and recoveryPending=true!
  {
    const { dataDir, themesDir } = await seedExisting("restore-fails");
    const { fetchImpl } = makeMockFetch();
    let renameCalls = 0;
    let caughtError = null;
    try {
      await installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir,
        fetchImpl,
        fsOps: {
          rename: async (from, to) => {
            renameCalls += 1;
            if (renameCalls === 3) {
              const err = new Error("EACCES: permission denied on restore");
              err.code = "EACCES";
              throw err;
            }
            return fsp.rename(from, to);
          },
        },
        apply: async () => { throw markNotCommittedError(new Error("apply failed")); },
      });
      assert.fail("expected error");
    } catch (err) {
      caughtError = err;
    }
    assert.ok(caughtError instanceof OnlineSkinInstallError);
    assert.equal(caughtError.phase, "restore-failed");
    assert.equal(caughtError.rolledBack, false);
    assert.equal(caughtError.recoveryPending, true);
    assert.ok(caughtError.backupPath && fs.existsSync(caughtError.backupPath), "backup file must remain recoverable on disk");
    assert.deepEqual(await fsp.readFile(caughtError.backupPath), prevMarker);
    const remaining = await fsp.readdir(themesDir);
    assert.ok(remaining.some((name) => name.includes(".previous-")));
  }

  // 5. Codex counterexample C: apply() succeeds and selects target file, then cancel/disconnect occurs in post-apply (no rollbackApply).
  // Target persistent file MUST NOT be deleted out from under the renderer, and backend MUST NOT claim "原背景保持不变"!
  {
    const dataDir = path.join(dir, "committed-then-cancelled");
    const { fetchImpl } = makeMockFetch();
    const ac = new AbortController();
    let selectedByRenderer = null;
    const backend = createControlCenterBackend({
      host: "workbuddy",
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: async (skinId) => {
        const res = await installApprovedSkinToStateHost({
          skinId,
          dataDir,
          fetchImpl,
          signal: ac.signal,
          apply: async ({ file }) => {
            selectedByRenderer = file;
            // Cancel right as apply commits (before onApplied/checkAlive after apply).
            ac.abort();
          },
        });
        return { ok: true, message: res.message };
      },
    });
    const reply = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    assert.equal(reply.ok, false);
    assert.equal(reply.applied, true);
    assert.equal(reply.rolledBack, false);
    assert.doesNotMatch(String(reply.error), /原背景保持不变/, "must NOT claim previous background unchanged when apply committed");
    assert.ok(selectedByRenderer && fs.existsSync(selectedByRenderer), "committed persistent file must stay on disk so renderer is not broken");
  }

  // 6. Post-apply failure WITH explicit rollbackApply -> renderer reverts cleanly and previous file bytes are restored!
  {
    const { dataDir, prevFile } = await seedExisting("post-apply-rollback");
    const { fetchImpl } = makeMockFetch();
    let rolledBackRenderer = false;
    await assert.rejects(
      () => installApprovedSkinToStateHost({
        skinId: "skin-12345678",
        dataDir,
        fetchImpl,
        apply: async () => {},
        onApplied: async () => { throw new Error("post-apply telemetry disconnect"); },
        rollbackApply: async () => { rolledBackRenderer = true; },
      }),
      (err) => err instanceof OnlineSkinInstallError && err.phase === "post-apply" && err.applied === false && err.rolledBack === true,
    );
    assert.equal(rolledBackRenderer, true);
    assert.deepEqual(await fsp.readFile(prevFile), prevMarker);
  }

  // 7a. Separate applyTimeoutMs WITH confirmed renderer cancellation (verifyApplied -> "not-committed") rolls back cleanly.
  {
    const { dataDir, prevFile } = await seedExisting("apply-timeout-cancelled");
    const { fetchImpl } = makeMockFetch();
    const backend = createControlCenterBackend({
      host: "cursor",
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: async (skinId, signal) => {
        const res = await installApprovedSkinToStateHost({
          skinId,
          dataDir,
          fetchImpl,
          signal,
          applyTimeoutMs: 30,
          apply: async () => {
            await new Promise((resolve) => setTimeout(resolve, 250));
          },
          verifyApplied: async () => "not-committed",
        });
        return { ok: true, message: res.message };
      },
    });
    const res = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    assert.equal(res.ok, false);
    assert.equal(res.applied, false);
    assert.equal(res.rolledBack, true);
    assert.match(String(res.error), /超时/);
    assert.deepEqual(await fsp.readFile(prevFile), prevMarker);
  }

  // 7b. Separate applyTimeoutMs WITHOUT non-commit confirmation (original stalled apply without verifyApplied):
  //     MUST preserve new file + backup + journal, report pendingVerify=true & rolledBack=false, never "原背景保持不变"!
  {
    const { dataDir, prevFile, themesDir } = await seedExisting("apply-timeout-unknown");
    const { fetchImpl } = makeMockFetch();
    let lateSelected = null;
    let lateDone;
    const latePromise = new Promise((resolve) => { lateDone = resolve; });
    const backend = createControlCenterBackend({
      host: "cursor",
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: async (skinId, signal) => {
        const res = await installApprovedSkinToStateHost({
          skinId,
          dataDir,
          fetchImpl,
          signal,
          applyTimeoutMs: 35,
          apply: async ({ file }) => {
            await new Promise((resolve) => setTimeout(resolve, 120));
            lateSelected = file;
            lateDone();
          },
        });
        return { ok: true, message: res.message };
      },
    });
    const res = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    assert.equal(res.ok, false);
    assert.equal(res.applied, false);
    assert.equal(res.rolledBack, false);
    assert.equal(res.pendingVerify, true);
    assert.equal(res.recoveryPending, true);
    assert.doesNotMatch(String(res.error), /原背景保持不变|已回滚/);
    assert.doesNotMatch(String(res.error), /[A-Za-z]:\\/);
    await latePromise;
    assert.equal(lateSelected, prevFile);
    assert.deepEqual(await fsp.readFile(prevFile), VALID_PNG, "late-committed file MUST remain readable on disk");
    const files = await fsp.readdir(themesDir);
    const backupName = files.find((f) => f.includes(".previous-"));
    assert.ok(backupName, "previous bytes backup must be preserved");
    assert.deepEqual(await fsp.readFile(path.join(themesDir, backupName)), prevMarker);
    // The renderer callback resolves before the asynchronous journal update.
    // Join the same disk queue before teardown, then verify its final state.
    await new Promise(resolve => setImmediate(resolve));
    const report = await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: lateSelected });
    assert.equal(report.keptActive, 1);
    assert.deepEqual(await fsp.readFile(prevFile), VALID_PNG);
    assert.deepEqual(await fsp.readdir(themesDir), [path.basename(prevFile)]);
    assert.equal(fs.existsSync(path.join(dataDir, ".online-install.lock")), false);
  }
});

test("B04 v5n: cleanup EBUSY never claims rollback, back-to-back same-skinId late #1 cannot clobber #2, and reconnect reconciliation is idempotent & fail-closed", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-v5n-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const prevMarker = Buffer.from("OLD_BYTES_BEFORE_V5N");

  // 1. Confirmed-not-committed + fsOps.rm throws EBUSY -> phase=cleanup-failed, rolledBack=false, backup & journal preserved!
  {
    const dataDir = path.join(dir, "cleanup-ebusy");
    const themesDir = path.join(dataDir, "themes");
    await fsp.mkdir(themesDir, { recursive: true });
    const targetFile = path.join(themesDir, "skin-12345678.png");
    await fsp.writeFile(targetFile, prevMarker);
    const { fetchImpl } = makeMockFetch();
    const backend = createControlCenterBackend({
      host: "cursor",
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: async (skinId, signal) => {
        const res = await installApprovedSkinToStateHost({
          skinId,
          dataDir,
          fetchImpl,
          signal,
          fsOps: {
            rm: async (p, opts) => {
              if (path.resolve(String(p)) === path.resolve(targetFile)) {
                throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
              }
              return fsp.rm(p, opts);
            },
          },
          apply: async () => {
            throw markNotCommittedError(new Error("DOM input missing"));
          },
        });
        return { ok: true, message: res.message };
      },
    });
    const res = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    assert.equal(res.ok, false);
    assert.equal(res.status, "cleanup-failed");
    assert.equal(res.rolledBack, false);
    assert.equal(res.pendingVerify, true);
    assert.equal(res.recoveryPending, true);
    assert.doesNotMatch(String(res.error), /原背景保持不变|已回滚/);
    assert.deepEqual(await fsp.readFile(targetFile), VALID_PNG);
    const names = await fsp.readdir(themesDir);
    assert.ok(names.some((n) => n.includes(".previous-")));
    assert.ok(names.includes(".online-install-journal.json"));

    // Corrupt/unreadable state during reconnect -> conservatively preserves everything!
    const preserved = await reconcilePendingOnlineInstalls({ dataDir, stateReadable: false });
    assert.equal(preserved.reconciled, 0);
    assert.equal(preserved.preserved, 1);
    assert.equal(fs.existsSync(targetFile), true);

    // Readable state where targetFile is NOT active -> removes unused new file and restores old bytes cleanly!
    const restored = await reconcilePendingOnlineInstalls({
      dataDir,
      activeWallpaper: path.join(dir, "other.png"),
      knownThemePaths: [],
      stateReadable: true,
    });
    assert.equal(restored.restored, 1);
    assert.equal(restored.preserved, 0);
    assert.deepEqual(await fsp.readFile(targetFile), prevMarker);
    // Second reconcile is idempotent no-op!
    const again = await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: null, stateReadable: true });
    assert.equal(again.reconciled, 0);
    assert.deepEqual(await fsp.readFile(targetFile), prevMarker);
  }

  // 2. Back-to-back installs for the SAME skinId where #1 times out and settles LATE after #2 commits:
  //    #1 MUST NEVER delete or overwrite #2's bytes, and reconnect reconciliation preserves #2!
  {
    const dataDir = path.join(dir, "back-to-back-same-skin");
    const targetFile = path.join(dataDir, "themes", "skin-12345678.png");
    const { fetchImpl: fetchV1 } = makeMockFetch({ pngBytes: VALID_PNG });
    const { fetchImpl: fetchV2 } = makeMockFetch({ pngBytes: VALID_PNG_V2 });
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

    await assert.rejects(
      () =>
        installApprovedSkinToStateHost({
          skinId: "skin-12345678",
          dataDir,
          fetchImpl: fetchV1,
          applyTimeoutMs: 30,
          apply: async () => {
            await firstGate;
            throw markNotCommittedError(new Error("late failure from #1"));
          },
        }),
      (err) => err instanceof OnlineSkinInstallError && err.pendingVerify === true && err.rolledBack === false,
    );
    assert.deepEqual(await fsp.readFile(targetFile), VALID_PNG);

    // Install #2 for the SAME skinId succeeds with VALID_PNG_V2!
    const secondRes = await installApprovedSkinToStateHost({
      skinId: "skin-12345678",
      dataDir,
      fetchImpl: fetchV2,
      apply: async ({ file }) => {
        assert.deepEqual(await fsp.readFile(file), VALID_PNG_V2);
      },
    });
    assert.equal(secondRes.ok, true);

    assert.notEqual(secondRes.file, targetFile);
    assert.deepEqual(await fsp.readFile(targetFile), VALID_PNG, "late first reader still sees the first version");
    // Now release #1's late promise -> #2's file MUST remain intact!
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(await fsp.readFile(secondRes.file), VALID_PNG_V2, "late #1 must NOT delete or overwrite #2 target");

    // Reconcile even when activeWallpaper is null: #1's stale journal has V1 sha256 != V2 sha256,
    // so it MUST NOT delete #2's V2 file!
    const rec = await reconcilePendingOnlineInstalls({
      dataDir,
      activeWallpaper: null,
      knownThemePaths: [],
      stateReadable: true,
    });
    assert.equal(rec.removed, 0);
    assert.deepEqual(await fsp.readFile(secondRes.file), VALID_PNG_V2, "reconcile must not delete newer install with different sha256");
  }

  // 3. The same path can still be selected from the previous version.
  // Only a successful late apply acknowledgement authorizes backup cleanup.
  {
    const dataDir = path.join(dir, "reconcile-kept-active");
    const ack = Promise.withResolvers();
    const themesDir = path.join(dataDir, "themes");
    await fsp.mkdir(themesDir, { recursive: true });
    const targetFile = path.join(themesDir, "skin-12345678.png");
    await fsp.writeFile(targetFile, prevMarker);
    const { fetchImpl } = makeMockFetch();
    await assert.rejects(
      () =>
        installApprovedSkinToStateHost({
          skinId: "skin-12345678",
          dataDir,
          fetchImpl,
          applyTimeoutMs: 25,
          apply: async () => {
            await ack.promise;
          },
        }),
      (err) => err instanceof OnlineSkinInstallError && err.pendingVerify === true,
    );
    const snapshot = { dataDir, activeWallpaper: targetFile, knownThemePaths: [targetFile], stateReadable: true };
    const pending = await reconcilePendingOnlineInstalls(snapshot);
    assert.equal(pending.preserved, 1);
    const backup = (await fsp.readdir(themesDir)).find((name) => name.includes(".previous-"));
    assert.deepEqual(await fsp.readFile(path.join(themesDir, backup)), prevMarker);
    ack.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    const rec = await reconcilePendingOnlineInstalls(snapshot);
    assert.equal(rec.keptActive, 1);
    assert.equal(rec.preserved, 0);
    assert.deepEqual(await fsp.readFile(targetFile), VALID_PNG);
    assert.deepEqual(await fsp.readdir(themesDir), ["skin-12345678.png"]);
    assert.equal((await reconcilePendingOnlineInstalls(snapshot)).reconciled, 0);
  }
});

test("B04 reconnect retries confirmed rollback even if the old state still references the same path", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-retry-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const skinId = "skin-12345678";
  const busy = async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); };
  for (const phase of ["cleanup-failed", "restore-failed"]) {
    const dataDir = path.join(root, phase);
    const file = path.join(dataDir, "themes", skinId + ".png");
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, VALID_PNG_V2);
    const snapshot = { dataDir, activeWallpaper: file, knownThemePaths: [file], stateReadable: true };
    let backup;
    await assert.rejects(installApprovedSkinToStateHost({
      dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
      fsOps: {
        rm: (p, opts) => p === file && phase === "cleanup-failed" ? busy() : fsp.rm(p, opts),
        rename: (src, dst) => src.includes(".previous-") ? busy() : fsp.rename(src, dst),
      },
      apply: async () => { throw markNotCommittedError(new Error("input missing")); },
    }), (err) => { backup = err.backupPath; return err.phase === phase && err.recoveryPending; });
    assert.equal((await reconcilePendingOnlineInstalls({ ...snapshot, fsOps: { rename: busy } })).preserved, 1);
    assert.deepEqual(await fsp.readFile(backup), VALID_PNG_V2);
    assert.equal((await reconcilePendingOnlineInstalls(snapshot)).restored, 1);
    assert.equal((await reconcilePendingOnlineInstalls(snapshot)).reconciled, 0);
    assert.deepEqual(await fsp.readFile(file), VALID_PNG_V2);
    assert.deepEqual(await fsp.readdir(path.dirname(file)), [skinId + ".png"]);
  }
});

test("B04 a stale cleanup retry cannot roll back a later successful install of identical bytes", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-same-bytes-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const skinId = "skin-12345678";
  const file = path.join(dataDir, "themes", skinId + ".png");
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, VALID_PNG_V2);
  const opts = { dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl };
  await assert.rejects(installApprovedSkinToStateHost({
    ...opts,
    fsOps: { rm: async (p, flags) => {
      if (p === file) throw new Error("busy");
      return fsp.rm(p, flags);
    } },
    apply: async () => { throw markNotCommittedError(new Error("cancelled")); },
  }), (err) => err.phase === "cleanup-failed");
  await installApprovedSkinToStateHost({ ...opts, apply: async () => {} });
  const rec = await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: file, stateReadable: true });
  assert.equal(rec.restored, 0);
  assert.deepEqual(await fsp.readFile(file), VALID_PNG);
});

test("B04 an empty reconnect snapshot cannot disprove a late renderer commit", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-late-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const gate = Promise.withResolvers();
  let target;
  await assert.rejects(installApprovedSkinToStateHost({
    dataDir, skinId: "skin-12345678", fetchImpl: makeMockFetch().fetchImpl, applyTimeoutMs: 25,
    apply: async ({ file }) => { target = file; await gate.promise; },
  }), (err) => err.pendingVerify && !err.rolledBack);
  const snapshot = { dataDir, stateReadable: true, activeWallpaper: null };
  assert.equal((await reconcilePendingOnlineInstalls(snapshot)).preserved, 1);
  gate.resolve();
  assert.equal((await reconcilePendingOnlineInstalls({ ...snapshot, activeWallpaper: target })).keptActive, 1);
  assert.deepEqual(await fsp.readFile(target), VALID_PNG);
});

test("B04 v5n realistic callbacks: extracted desktop-cdp-runner (with real default 30s timeout vs ~30.9s late receipt + ack-lost + cancel) and WorkBuddy runner", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-runners-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const { fetchImpl, skins } = makeMockFetch();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = prevFetch; });

  // Part A: Extract real setFileInput + installOnlineSkinDesktop from scripts/desktop-cdp-runner.mjs
  const desktopSrc = await fsp.readFile(path.join(repoRoot, "scripts", "desktop-cdp-runner.mjs"), "utf8");
  const extractSlice = (src, start, end) => {
    const a = src.indexOf(start);
    const b = src.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `slice ${start}..${end} must exist`);
    return src.slice(a, b);
  };
  const desktopCode =
    extractSlice(desktopSrc, "function mediaIdentity(", "function openExternal(") +
    extractSlice(desktopSrc, "function installOnlineSkinDesktop(", "async function buildCatalog(");
  const coreMod = await import("../dist/index.js");
  const makeDesktopInstaller = new Function(
    "fs", "path", "crypto", "core", "args", "spec", "dataRoot", "activeConnection", "skinRegistry", "enqueueGalleryApply", "evaluate",
    desktopCode + "\nreturn installOnlineSkinDesktop;",
  );

  // Exercise both a changed selection and an unchanged pre-existing path.
  const desktopOutcomes = await Promise.all(
    ["normal", "ack-lost", "ack-lost-unflushed", "stale-selection", "slow-receipt-30.9s", "live-cancel-before-commit"].map(async (mode) => {
      const dataRoot = path.join(dir, "desktop-" + mode);
      const themesDir = path.join(dataRoot, "themes");
      await fsp.mkdir(themesDir, { recursive: true });
      const prevFile = path.join(themesDir, "skin-12345678.png");
      const oldBytes = Buffer.from("PREV_DESKTOP_BYTES");
      if (mode === "live-cancel-before-commit" || mode === "ack-lost-unflushed" || mode === "stale-selection") {
        await fsp.writeFile(prevFile, oldBytes);
      }
      const stateFile = path.join(dataRoot, "state.json");
      if (mode === "stale-selection") await fsp.writeFile(stateFile, JSON.stringify({ wallpaper: prevFile }));
      let target = null;
      let cancelledInRenderer = false;
      const start = Date.now();
      const connection = {
        send: async (method, params) => {
          if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
          if (method === "DOM.querySelector") return { nodeId: 2 };
          if (method === "DOM.setFileInputFiles") {
            target = params.files[0];
            if (mode === "stale-selection") throw new Error("CDP lost during file input");
          }
          return {};
        },
      };
      const evaluate = async (_c, expr) => {
        if (expr.includes("__bcDesktopPrepareFile")) return true;
        if (expr.includes("dispatchEvent")) {
          assert.ok(target && fs.existsSync(target));
          if (mode !== "live-cancel-before-commit" && mode !== "ack-lost-unflushed") {
            fs.writeFileSync(stateFile, JSON.stringify({ wallpaper: target, themes: [{ id: "t1", path: target }] }));
          }
          return true;
        }
        if (expr.includes("__bcDesktopApplyResult")) {
          if (mode === "ack-lost" || mode === "ack-lost-unflushed") throw new Error("CDP WebSocket is not open.");
          if (mode === "slow-receipt-30.9s" && Date.now() - start < 30_900) return undefined;
          if (mode === "live-cancel-before-commit") return undefined;
          return { status: "ok" };
        }
        if (expr.includes("__bcDesktopCancelApply")) {
          if (mode === "live-cancel-before-commit") {
            cancelledInRenderer = true;
            return { status: "cancelled-not-committed" };
          }
          if (mode === "ack-lost" || mode === "ack-lost-unflushed") throw new Error("CDP WebSocket is not open.");
          return null;
        }
        throw new Error("unexpected eval: " + expr);
      };
      const install = makeDesktopInstaller(
        fs, path, crypto, coreMod, { host: "cursor" }, { displayName: "Cursor" },
        dataRoot, connection, new Map([["skin-12345678", skins["skin-12345678"]]]),
        createSerialTaskQueue(), evaluate,
      );
      const backend = createControlCenterBackend({
        host: "cursor",
        applyCurrentHostTheme: async () => ({ ok: true }),
        clearBackground: async () => ({ ok: true }),
        onlineInstall: (id, signal) => install(id, { connection, signal }),
      });
      const result = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
      const elapsedMs = Date.now() - start;
      return { mode, result, elapsedMs, target, stateFile, prevFile, oldBytes, cancelledInRenderer };
    }),
  );

  for (const item of desktopOutcomes) {
    if (item.mode === "normal") {
      assert.equal(item.result.ok, true);
      assert.equal(fs.existsSync(item.target), true);
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
    } else if (item.mode === "ack-lost") {
      assert.equal(item.result.ok, false);
      assert.equal(item.result.applied, true, "flushed state.json confirms selection after CDP drop");
      assert.equal(item.result.rolledBack, false);
      assert.equal(fs.existsSync(item.target), true, "ack-lost must preserve selected target on disk");
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
      assert.equal(JSON.parse(fs.readFileSync(item.stateFile, "utf8")).wallpaper, item.target);
    } else if (item.mode === "ack-lost-unflushed" || item.mode === "stale-selection") {
      assert.equal(item.result.ok, false);
      assert.equal(item.result.applied, false);
      assert.equal(item.result.rolledBack, false);
      assert.equal(item.result.pendingVerify, true);
      assert.equal(item.result.recoveryPending, true);
      assert.doesNotMatch(String(item.result.error), /原背景保持不变|已回滚/);
      assert.doesNotMatch(String(item.result.error), /[A-Za-z]:\\/);
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG, "unflushed ack-lost must preserve new file");
      const files = await fsp.readdir(path.dirname(item.target));
      assert.ok(files.some((f) => f.includes(".previous-")), "old bytes backup must be preserved");
      assert.ok(files.includes(".online-install-journal.json"), "journal must be written");
    } else if (item.mode === "slow-receipt-30.9s") {
      assert.ok(item.elapsedMs >= 29_500, `real default 30s timeout expected, got ${item.elapsedMs}ms`);
      assert.equal(item.result.ok, false);
      assert.equal(item.result.rolledBack, false);
      assert.equal(fs.existsSync(item.target), true, "slow-receipt past 30s must NOT delete selected target");
      assert.deepEqual(await fsp.readFile(item.target), VALID_PNG);
      assert.equal(JSON.parse(fs.readFileSync(item.stateFile, "utf8")).wallpaper, item.target);
      assert.doesNotMatch(String(item.result.error), /原背景保持不变|已回滚/);
    } else if (item.mode === "live-cancel-before-commit") {
      assert.equal(item.cancelledInRenderer, true);
      assert.equal(item.result.ok, false);
      assert.equal(item.result.rolledBack, true);
      assert.deepEqual(await fsp.readFile(item.prevFile), item.oldBytes, "confirmed live cancel restores previous bytes");
    }
  }

  // Part B: WorkBuddy realistic runner callback (normal, ack-lost, live-cancel-before-commit, committed-then-disconnect)
  const wbSrc = await fsp.readFile(path.join(repoRoot, "scripts", "wb-cdp-runner.mjs"), "utf8");
  const wbCode = extractSlice(wbSrc, "function installOnlineSkinWorkBuddy(", "function mediaIdentity(");
  const makeWbInstaller = new Function(
    "fs", "path", "core", "DATA_DIR", "STATE_FILE", "galleryConn", "galleryApplyFn",
    "skinRegistry", "enqueueGalleryApply", "evaluate", "readPersistState", "log",
    "let pendingNameDiagnostic = null;\n" + wbCode + "\nreturn installOnlineSkinWorkBuddy;",
  );
  for (const mode of ["normal", "ack-lost", "stale-selection", "live-cancel"]) {
    const wbDataDir = path.join(dir, "wb-" + mode);
    const wbThemesDir = path.join(wbDataDir, "themes");
    await fsp.mkdir(wbThemesDir, { recursive: true });
    const wbPrev = path.join(wbThemesDir, "skin-12345678.png");
    const wbOldBytes = Buffer.from("WB_OLD_BYTES");
    await fsp.writeFile(wbPrev, wbOldBytes);
    const wbStateFile = path.join(wbDataDir, "state.json");
    if (mode === "stale-selection") await fsp.writeFile(wbStateFile, JSON.stringify({ wallpaper: wbPrev }));
    let selectedPath = null;
    const conn = {};
    const applyFn = async ({ file }) => {
      if (mode === "stale-selection") throw new Error("no receipt");
      if (mode === "normal") {
        selectedPath = file;
        fs.writeFileSync(wbStateFile, JSON.stringify({ wallpaper: file, activeThemeId: "t1", themes: [{ id: "t1", name: "樱花物语", path: file }] }));
        return;
      }
      if (mode === "ack-lost") {
        selectedPath = file;
        fs.writeFileSync(wbStateFile, JSON.stringify({ wallpaper: file, activeThemeId: "t1", themes: [{ id: "t1", name: "樱花物语", path: file }] }));
        throw new Error("CDP WebSocket closed after WorkBuddy selection");
      }
      if (mode === "live-cancel") {
        throw new Error("WorkBuddy apply interrupted before commit");
      }
    };
    const evaluate = async (_c, expr) => {
      if (expr.includes("__bcCancelBackgroundApply")) {
        if (mode === "live-cancel") return { status: "cancelled-not-committed" };
        throw new Error("CDP closed");
      }
      if (expr.includes("__bcPersistGet")) {
        return fs.existsSync(wbStateFile) ? fs.readFileSync(wbStateFile, "utf8") : null;
      }
      return null;
    };
    const readPersistState = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
    const wbInstall = makeWbInstaller(
      fs, path, coreMod, wbDataDir, wbStateFile, conn, applyFn,
      new Map([["skin-12345678", skins["skin-12345678"]]]), createSerialTaskQueue(),
      evaluate, readPersistState, { info() {}, warn() {} },
    );
    const backend = createControlCenterBackend({
      host: "workbuddy",
      applyCurrentHostTheme: async () => ({ ok: true }),
      clearBackground: async () => ({ ok: true }),
      onlineInstall: (id, signal) => wbInstall(id, { connection: conn, applyFn, signal }),
    });
    const res = await backend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
    if (mode === "normal") {
      assert.equal(res.ok, true);
      assert.deepEqual(await fsp.readFile(selectedPath), VALID_PNG);
    } else if (mode === "ack-lost") {
      assert.equal(res.ok, false);
      assert.equal(res.applied, true, "disk state.json confirms WorkBuddy selected the file");
      assert.equal(res.rolledBack, false);
      assert.deepEqual(await fsp.readFile(selectedPath), VALID_PNG);
      assert.doesNotMatch(String(res.error), /原背景保持不变|已回滚/);
    } else if (mode === "stale-selection") {
      assert.equal(res.pendingVerify, true);
      assert.equal(res.rolledBack, false);
      const rec = await reconcilePendingOnlineInstalls({ dataDir: wbDataDir, activeWallpaper: wbPrev, stateReadable: true });
      assert.equal(rec.preserved, 1);
      const backup = (await fsp.readdir(wbThemesDir)).find((file) => file.includes(".previous-"));
      assert.deepEqual(await fsp.readFile(path.join(wbThemesDir, backup)), wbOldBytes);
    } else if (mode === "live-cancel") {
      assert.equal(res.ok, false);
      assert.equal(res.rolledBack, true);
      assert.deepEqual(await fsp.readFile(wbPrev), wbOldBytes, "WorkBuddy live-cancel restores old bytes");
    }
  }
});

test("B04: DSH gallery.installSkin and Codex online-install succeed with offline mock catalog and clean up on failure/cancel", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b04-dsh-codex-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const { createGalleryHandlers } = await import("../../../integrations/deepseek-harness/gallery-host.mjs");
  const { fetchImpl } = makeMockFetch();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = prevFetch; });

  const imported = [];
  const dshRoot = path.join(dir, "dsh");
  const gallery = createGalleryHandlers({
    dataRoot: dshRoot,
    actions: {
      importTheme: async (input) => {
        imported.push(input);
        return { ok: true, theme: { id: "dsh-installed", name: input.name }, message: `已安装「${input.name}」` };
      },
    },
  });

  // DSH image & video install via Control Center backend
  const dshBackend = createControlCenterBackend({
    host: "dsh",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    onlineInstall: (skinId, signal) => gallery.installSkin(skinId, { signal }),
  });

  const dshImg = await dshBackend.handle({ action: "online-install", payload: { id: "skin-12345678" } });
  assert.equal(dshImg.ok, true);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].provenance.sourceSkinId, "skin-12345678");

  const dshVid = await dshBackend.handle({ action: "online-install", payload: { id: "skin-87654321" } });
  assert.equal(dshVid.ok, true);
  assert.equal(imported.length, 2);
  assert.ok(imported[1].videoPath);

  // DSH abort preserves previous state and cleans temp dir
  const ac = new AbortController();
  ac.abort();
  const dshCancelled = await gallery.installSkin("skin-12345678", { signal: ac.signal });
  assert.equal(dshCancelled.ok, false);
  const dshTmp = await fsp.readdir(path.join(dshRoot, "tmp", "gallery")).catch(() => []);
  assert.deepEqual(dshTmp, []);

  // Codex console-host online-install
  const { createConsoleHost } = await import("../../adapter-codex/dist/console-host.js");
  const codexRoot = path.join(dir, "codex");
  const codexImported = [];
  const consoleHost = createConsoleHost({
    dataRoot: codexRoot,
    status: async () => ({ manifest: { background: null }, muted: true, themeId: null }),
    listSavedThemes: async () => [],
    applyAndSaveTheme: async (input, name) => {
      codexImported.push({ input, name });
      return { ok: true, theme: { id: "cx-1", name }, backgroundChanged: true };
    },
    useSavedTheme: async () => ({ ok: true }),
    apply: async () => ({ ok: true }),
    deleteSavedTheme: async () => true,
  });
  const codexRes = await consoleHost.handleControlCenter({
    action: "online-install",
    payload: { id: "skin-12345678" },
  });
  assert.equal(codexRes.ok, true);
  assert.equal(codexImported.length, 1);
  assert.equal(codexImported[0].input.provenance.sourceSkinId, "skin-12345678");
});

test("audit185: confirmed noncommit must not roll back a newer independently replaced file", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-independent-replacement-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const skinId = "skin-12345678";
  const file = path.join(dataDir, "themes", skinId + ".png");
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, VALID_PNG_V2);
  const fresh = Buffer.from("new independently selected wallpaper");
  let rejected;
  try {
    await installApprovedSkinToStateHost({ dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
      apply: async () => {
        await fsp.writeFile(file + ".new", fresh);
        await fsp.rename(file + ".new", file);
        throw markNotCommittedError(new Error("selection cancelled"));
      } });
  } catch (e) { rejected = e; }
  assert.deepEqual(await fsp.readFile(file), fresh);
  assert.equal(rejected.rolledBack, false);
  assert.deepEqual(await fsp.readFile(rejected.backupPath), VALID_PNG_V2);
  assert.equal((await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: file })).preserved, 1);
  assert.deepEqual(await fsp.readFile(file), fresh);
});

test("audit185: committed install with busy backup gets a durable cleanup retry", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-committed-busy-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const skinId = "skin-12345678";
  const file = path.join(dataDir, "themes", skinId + ".png");
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, VALID_PNG_V2);
  const res = await installApprovedSkinToStateHost({ dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
    fsOps: { rm: (p, opts) => String(p).includes(".previous-") ?
      Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : fsp.rm(p, opts) },
    apply: async () => {} });
  assert.equal(res.ok, true);
  assert.equal((await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: file })).keptActive, 1);
  assert.deepEqual(await fsp.readdir(path.dirname(file)), [skinId + ".png"]);
  assert.deepEqual(await fsp.readFile(file), VALID_PNG);
});

test("audit185: damaged prior recovery journal is not silently discarded or overwritten", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-journal-integrity-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const skinId = "skin-12345678";
  const dir = path.join(dataDir, "themes");
  await fsp.mkdir(dir, { recursive: true });
  const journal = path.join(dir, ".online-install-journal.json");
  await fsp.writeFile(journal, "{interrupted");
  const recoveryError = await reconcilePendingOnlineInstalls({ dataDir }).then(() => null, e => e);
  const installError = await installApprovedSkinToStateHost({ dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
    apply: async () => { throw new Error("confirmation missing"); } }).then(() => null, e => e);
  assert.equal(await fsp.readFile(journal, "utf8"), "{interrupted");
  assert.match(recoveryError?.message ?? "", /恢复记录/);
  assert.match(installError?.message ?? "", /恢复记录/);
});

test("audit185: video digest and reconnect do not require a whole-media readFile", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-stream-digest-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const skinId = "skin-87654321";
  const file = path.join(dataDir, "themes", skinId + ".mp4");
  const read = fsp.readFile.bind(fsp);
  let wholeMediaReads = 0;
  t.mock.method(fsp, "readFile", (p, ...args) => {
    if (p === file) { wholeMediaReads++; throw new Error("whole-file video read unavailable"); }
    return read(p, ...args);
  });
  await assert.rejects(installApprovedSkinToStateHost({ dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
    apply: async () => { throw new Error("receipt missing"); } }), (e) => e.pendingVerify);
  const report = await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: file });
  assert.equal(wholeMediaReads, 0);
  assert.equal(report.keptActive, 1);
});

test("audit185: journal-write error reports manual recovery and releases the install owner", async (t) => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-manual-recovery-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  const skinId = "skin-12345678";
  const dir = path.join(dataDir, "themes");
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, skinId + ".png");
  const journal = path.join(dir, ".online-install-journal.json");
  await fsp.writeFile(file, VALID_PNG_V2);
  const rename = fsp.rename.bind(fsp);
  t.mock.method(fsp, "rename", (src, dst) => {
    if (dst === journal) throw Object.assign(new Error("journal busy"), { code: "EBUSY" });
    return rename(src, dst);
  });
  let err;
  try {
    await installApprovedSkinToStateHost({ dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
      apply: async () => { throw new Error("receipt missing"); } });
  } catch (e) { err = e; }
  assert.equal(err.recoveryPending, false);
  assert.match(err.message, /无法保存.*手动核对/);
  assert.deepEqual(await fsp.readFile(err.backupPath), VALID_PNG_V2);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(fs.existsSync(path.join(dataDir, ".online-install-move.json")), true);
  t.mock.restoreAll();
  assert.equal((await installApprovedSkinToStateHost({ dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
    apply: async () => {} })).ok, true);
});

test("a duplicate pending request or unknown journal version never replaces recovery evidence", async t => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-journal-retry-"));
  t.after(() => fsp.rm(dataDir, {recursive: true, force: true}));
  const options = {dataDir, skinId: "skin-12345678", requestId: "retry", fetchImpl: makeMockFetch().fetchImpl,
    apply: async () => { throw new Error("lost receipt"); }};
  await assert.rejects(installApprovedSkinToStateHost(options), err => err.recoveryPending === true);
  const journal = path.join(dataDir, "themes", ".online-install-journal.json");
  const previous = await fsp.readFile(journal, "utf8");
  let calls = 0;
  await assert.rejects(installApprovedSkinToStateHost({...options, apply: async () => { calls++; }}), /恢复记录/);
  assert.equal(calls, 0);
  assert.equal(await fsp.readFile(journal, "utf8"), previous);
  const newer = JSON.stringify({ ...JSON.parse(previous), schema: "future-format" });
  await fsp.writeFile(journal, newer);
  await assert.rejects(reconcilePendingOnlineInstalls({dataDir}), /恢复记录/);
  assert.equal(await fsp.readFile(journal, "utf8"), newer);
});

test("a later equal-byte installation cannot authorize deleting the previous owner's backup", async t => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-late-owner-"));
  t.after(() => fsp.rm(dataDir, {recursive: true, force: true}));
  const skinId = "skin-12345678";
  const file = path.join(dataDir, "themes", skinId + ".png");
  await fsp.mkdir(path.dirname(file));
  await fsp.writeFile(file, VALID_PNG_V2);
  const result = await installApprovedSkinToStateHost({dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
    apply: async () => {}, onApplied: async () => { throw new Error("disconnected"); }}).catch(error => error);
  assert.equal(result.recoveryPending, true);
  await fsp.copyFile(file, file + ".new");
  await fsp.rename(file + ".new", file);
  assert.equal((await reconcilePendingOnlineInstalls({dataDir, activeWallpaper: file})).preserved, 1);
  assert.deepEqual(await fsp.readFile(result.backupPath), VALID_PNG_V2);
});

test("a crashed installer restores a missing destination but never replaces newer bytes", async t => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-move-recovery-"));
  t.after(() => fsp.rm(dataDir, {recursive: true, force: true}));
  const themes = path.join(dataDir, "themes");
  await fsp.mkdir(themes);
  const skinId = "skin-12345678", file = path.join(themes, skinId + ".png");
  const marker = path.join(dataDir, ".online-install-move.json");
  const lock = path.join(dataDir, ".online-install.lock");
  for (const replaced of [false, true]) {
    const backupPath = file + ".previous-1-1-abcdef";
    await fsp.writeFile(backupPath, VALID_PNG_V2);
    if (replaced) await fsp.writeFile(file, VALID_PNG);
    await fsp.writeFile(marker, JSON.stringify({
      schema: "beauticode.online-install-journal/v1", requestId: "paused", skinId,
      file, backupPath, state: "unknown-pending", createdAt: new Date().toISOString(),
    }));
    await fsp.writeFile(lock, JSON.stringify({
      pid: 4242424, purpose: "online install", nonce: "12345678-1234-1234-1234-123456789abc",
      startedAt: "2000-01-01T00:00:00.000Z",
    }));
    await fsp.utimes(lock, new Date(0), new Date(0));
    const report = await reconcilePendingOnlineInstalls({dataDir});
    assert.equal(report.preserved, replaced ? 1 : 0);
    assert.deepEqual(await fsp.readFile(file), replaced ? VALID_PNG : VALID_PNG_V2);
    if (replaced) assert.deepEqual(await fsp.readFile(backupPath), VALID_PNG_V2);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(lock), false);
  }
});
