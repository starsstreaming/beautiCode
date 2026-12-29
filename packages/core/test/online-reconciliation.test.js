import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OnlineSkinInstallError, createControlCenterBackend, installApprovedSkinToStateHost, markNotCommittedError, reconcilePendingOnlineInstalls } from "../dist/index.js";
import { makeMockFetch, VALID_PNG, VALID_PNG_V2 } from "./fixtures/skin-catalog.js";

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

for (const changed of [false, true]) {
  test("retry after restored media survives journal removal failure, replaced=" + changed, async t => {
    const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-restore-proof-"));
    t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
    const skinId = "skin-12345678";
    const file = path.join(dataDir, "themes", skinId + ".png");
    const journal = path.join(dataDir, "themes", ".online-install-journal.json");
    await fsp.mkdir(path.dirname(file));
    await fsp.writeFile(file, VALID_PNG_V2);
    await assert.rejects(installApprovedSkinToStateHost({
      dataDir, skinId, fetchImpl: makeMockFetch().fetchImpl,
      fsOps: { rm: async (target, options) => {
        if (target === file) throw new Error("busy");
        return fsp.rm(target, options);
      } },
      apply: async () => { throw markNotCommittedError(new Error("cancelled")); },
    }), { phase: "cleanup-failed" });

    const remove = fsp.rm;
    let fail = true;
    t.mock.method(fsp, "rm", async (target, options) => {
      if (target === journal && fail) {
        fail = false;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return remove(target, options);
    });
    const retry = () => reconcilePendingOnlineInstalls({ dataDir, stateReadable: true });
    await assert.rejects(retry(), { code: "EBUSY" });
    assert.deepEqual(await fsp.readFile(file), VALID_PNG_V2);
    if (changed) {
      await fsp.rename(file, file + ".original");
      await fsp.writeFile(file, VALID_PNG_V2);
    }
    const result = await retry();
    assert.equal(result.preserved, changed ? 1 : 0);
    assert.equal(result.restored, 0);
    assert.equal(fs.existsSync(journal), changed);
    assert.deepEqual(await fsp.readFile(file), VALID_PNG_V2);
  });
}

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
  assert.equal((await reconcilePendingOnlineInstalls({ ...snapshot, activeWallpaper: target })).preserved, 1);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await reconcilePendingOnlineInstalls({ ...snapshot, activeWallpaper: target })).keptActive, 1);
  assert.deepEqual(await fsp.readFile(target), VALID_PNG);
});
