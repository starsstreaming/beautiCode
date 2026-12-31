import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OnlineSkinInstallError, createControlCenterBackend, installApprovedSkinToStateHost, markNotCommittedError, reconcilePendingOnlineInstalls } from "../dist/index.js";
import { makeMockFetch, VALID_PNG } from "./fixtures/skin-catalog.js";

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
