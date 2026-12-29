import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../../core/dist/index.js";
import * as controlActions from "../src/control-actions.mjs";
import { listRecoverySnapshots, recoverDeleted } from "../src/theme-recovery.mjs";
import { legacySnapshot } from "./fixtures/legacy-snapshot.mjs";

const desktopSrcDir = fileURLToPath(new URL("../src", import.meta.url));

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("Pure in-app scope: browser-manager launcher exports are absent from core and control-actions", () => {
  assert.equal("openControlCenter" in core, false);
  assert.equal("launchControlCenter" in core, false);
  assert.equal("openUrlInBrowser" in controlActions, false);
  assert.equal("isLoopbackControlCenterUrl" in controlActions, false);
});

test("exit 2 for an entirely skipped install requires matching CLI and doctor results", async () => {
  const names = ["codex", "workbuddy", "doubao", "doubaowork", "cursor", "dsh"];
  const hosts = names.map(host => ({ host, code: "NOT_INSTALLED" }));
  const skipped = names.map(host => ({ host, outcome: "skipped" }));
  const run = (results, rows = hosts, code = 2) => controlActions.executeRepairAction(
    { action: "install-all" }, {
      runAllInstallAsync: async () => ({ code, stdout: JSON.stringify({ command: "install", ok: false, results }) }),
      diagnose: async () => ({ hosts: rows }),
    });
  const result = await run(skipped);
  assert.equal(result.status, "all-skipped");
  assert.equal(result.guardianReady, false);
  assert.deepEqual(result.skippedHosts, names);
  for (const rows of [skipped.slice(1), [skipped[1], ...skipped.slice(1)], undefined,
    [{ host: names[0], outcome: "failed" }, ...skipped.slice(1)]]) {
    assert.equal((await run(rows)).status, "failed");
  }
  assert.equal((await run(skipped, hosts.slice(1))).status, "failed");
  assert.equal((await run(skipped, hosts, 1)).status, "failed");
});

test("Review-1 rework: executeRepairAction classifies install-host and install-all from structured diagnosis, never claiming ready on GUARDIAN_FAILED", async () => {
  // 1. Codex review counterexample: installer exits code=0 with empty/non-Chinese stderr,
  //    but structured diagnosis reports GUARDIAN_FAILED -> MUST return ok:false & guardianReady:false!
  const guardianFailed = await controlActions.executeRepairAction(
    { action: "install-host", host: "codex" },
    {
      runHostInstallAsync: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      diagnose: async () => ({
        hosts: [{ host: "codex", code: "GUARDIAN_FAILED", reason: "未确认守护进程正常运行。" }],
      }),
    },
  );
  assert.equal(guardianFailed.ok, false);
  assert.equal(guardianFailed.status, "guardian-not-ready");
  assert.equal(guardianFailed.guardianReady, false);
  assert.equal(guardianFailed.diagnosticCode, "GUARDIAN_FAILED");
  assert.doesNotMatch(String(guardianFailed.message), /重新拉起守护|已就绪/);
  assert.ok(guardianFailed.diagnosis);

  // 2. Client not running / starting / unverified -> installed-pending-verify, NOT guardianReady!
  for (const code of ["NOT_RUNNING", "STARTING", "UNVERIFIED"]) {
    const pending = await controlActions.executeRepairAction(
      { action: "install-host", host: "codex" },
      {
        runHostInstallAsync: async () => ({ code: 0, stdout: "", stderr: "" }),
        diagnose: async () => ({ hosts: [{ host: "codex", code }] }),
      },
    );
    assert.equal(pending.ok, true, code);
    assert.equal(pending.status, "installed-pending-verify", code);
    assert.equal(pending.guardianReady, false, code);
    assert.equal(pending.pendingVerify, true, code);
    assert.doesNotMatch(String(pending.message), /重新拉起守护|已就绪/, code);
  }

  // 3. Confirmed healthy host (OK / CLEARED / NO_BACKGROUND) -> ready & guardianReady:true!
  for (const code of ["OK", "CLEARED", "NO_BACKGROUND"]) {
    const ready = await controlActions.executeRepairAction(
      { action: "install-host", host: "codex" },
      {
        runHostInstallAsync: async () => ({ code: 0, stdout: "", stderr: "" }),
        diagnose: async () => ({ hosts: [{ host: "codex", code }] }),
      },
    );
    assert.equal(ready.ok, true, code);
    assert.equal(ready.status, "ready", code);
    assert.equal(ready.guardianReady, true, code);
  }

  // 4. Client CDP disabled -> ok:false, client-blocked.
  const blocked = await controlActions.executeRepairAction(
    { action: "install-host", host: "cursor" },
    {
      runHostInstallAsync: async () => ({ code: 0, stdout: "", stderr: "" }),
      diagnose: async () => ({ hosts: [{ host: "cursor", code: "CLIENT_CDP_DISABLED" }] }),
    },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, "client-blocked");
  assert.equal(blocked.guardianReady, false);

  // 5. Non-zero exit code -> ok:false with diagnosis preserved.
  const nonZero = await controlActions.executeRepairAction(
    { action: "install-host", host: "codex" },
    {
      runHostInstallAsync: async () => ({ code: 1, stdout: "", stderr: "failed" }),
      diagnose: async () => ({ hosts: [{ host: "codex", code: "GUARDIAN_FAILED" }] }),
    },
  );
  assert.equal(nonZero.ok, false);
  assert.equal(nonZero.status, "failed");
  assert.equal(nonZero.guardianReady, false);
  assert.ok(nonZero.diagnosis);

  // 6. install-all with code=0 but one host GUARDIAN_FAILED -> partial-failed (ok:false)!
  const allPartial = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 0, stdout: "", stderr: "" }),
      diagnose: async () => ({
        hosts: [
          { host: "codex", code: "GUARDIAN_FAILED" },
          { host: "workbuddy", code: "OK" },
          { host: "doubao", code: "NOT_INSTALLED" },
        ],
      }),
    },
  );
  assert.equal(allPartial.ok, false);
  assert.equal(allPartial.status, "partial-failed");
  assert.equal(allPartial.guardianReady, false);
  assert.deepEqual(allPartial.failedHosts, ["codex"]);
  assert.deepEqual(allPartial.skippedHosts, ["doubao"]);

  // 7. v5n Review-1 table-driven consistency matrix for install-all & install-host:
  //    every explicit failure code (incl. MEDIA_MISSING, RESTORE_FAILED, RUNTIME_DIFFERENT, NOT_CONFIGURED,
  //    MEDIA_FAILED, UI_CHANGED, OCCLUDED, RUNTIME_MISSING, CONFIG_INVALID, INJECTION_FAILED, GUARDIAN_FAILED)
  //    MUST fail both single-host and install-all; CLIENT_CDP_DISABLED must distinguish client-blocked from waiting;
  //    all-skipped, unknown, pending, all-ready, and non-zero exit must all be classified consistently.
  const failureCodes = [
    "GUARDIAN_FAILED",
    "INJECTION_FAILED",
    "RUNTIME_MISSING",
    "RUNTIME_DIFFERENT",
    "CONFIG_INVALID",
    "UI_CHANGED",
    "OCCLUDED",
    "NOT_CONFIGURED",
    "MEDIA_MISSING",
    "MEDIA_FAILED",
    "RESTORE_FAILED",
  ];
  for (const code of failureCodes) {
    const diagnosis = {
      hosts: [
        { host: "cursor", code },
        { host: "codex", code: "OK" },
        { host: "doubao", code: "NOT_INSTALLED" },
      ],
    };
    const single = await controlActions.executeRepairAction(
      { action: "install-host", host: "cursor" },
      { runHostInstallAsync: async () => ({ code: 0 }), diagnose: async () => diagnosis },
    );
    const all = await controlActions.executeRepairAction(
      { action: "install-all" },
      { runAllInstallAsync: async () => ({ code: 0 }), diagnose: async () => diagnosis },
    );
    assert.equal(single.ok, false, `single ${code} must be ok:false`);
    assert.equal(single.guardianReady, false, `single ${code} must not claim guardianReady`);
    assert.equal(all.ok, false, `install-all ${code} must be ok:false`);
    assert.equal(all.status, "partial-failed", `install-all ${code} status`);
    assert.equal(all.guardianReady, false, `install-all ${code} must not claim guardianReady`);
    assert.deepEqual(all.failedHosts, ["cursor"], `install-all ${code} failedHosts`);
    assert.deepEqual(all.skippedHosts, ["doubao"], `install-all ${code} skippedHosts`);
    assert.ok(all.diagnosis, `install-all ${code} preserves diagnosis`);
  }

  // CLIENT_CDP_DISABLED distinguishes blocked from waiting in both single and aggregate modes.
  const allBlocked = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 0 }),
      diagnose: async () => ({
        hosts: [
          { host: "cursor", code: "CLIENT_CDP_DISABLED" },
          { host: "codex", code: "OK" },
          { host: "doubao", code: "NOT_INSTALLED" },
        ],
      }),
    },
  );
  assert.equal(allBlocked.ok, false);
  assert.equal(allBlocked.status, "client-blocked");
  assert.equal(allBlocked.guardianReady, false);
  assert.deepEqual(allBlocked.blockedHosts, ["cursor"]);
  assert.deepEqual(allBlocked.skippedHosts, ["doubao"]);

  // All healthy active hosts (with NOT_INSTALLED / UNSUPPORTED filtered out as skipped).
  const allReady = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 0 }),
      diagnose: async () => ({
        hosts: [
          { host: "codex", code: "OK" },
          { host: "workbuddy", code: "NO_BACKGROUND" },
          { host: "dsh", code: "CLEARED" },
          { host: "cursor", code: "OK" },
          { host: "doubao", code: "NOT_INSTALLED" },
          { host: "doubaowork", code: "UNSUPPORTED" },
        ],
      }),
    },
  );
  assert.equal(allReady.ok, true);
  assert.equal(allReady.status, "ready");
  assert.equal(allReady.guardianReady, true);
  assert.deepEqual(allReady.skippedHosts, ["doubao", "doubaowork"]);

  // All skipped (every host is NOT_INSTALLED or UNSUPPORTED).
  const allSkipped = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 0 }),
      diagnose: async () => ({
        hosts: [
          { host: "codex", code: "NOT_INSTALLED" },
          { host: "cursor", code: "UNSUPPORTED" },
          { host: "dsh", code: "NOT_INSTALLED" },
          { host: "workbuddy", code: "NOT_INSTALLED" },
          { host: "doubao", code: "NOT_INSTALLED" },
          { host: "doubaowork", code: "UNSUPPORTED" },
        ],
      }),
    },
  );
  assert.equal(allSkipped.ok, true);
  assert.equal(allSkipped.status, "all-skipped");
  assert.equal(allSkipped.guardianReady, false);
  assert.deepEqual(allSkipped.skippedHosts, ["codex", "cursor", "dsh", "workbuddy", "doubao", "doubaowork"]);

  // Pending-verify & unknown future code stay pending without claiming ready.
  const allPending = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 0 }),
      diagnose: async () => ({
        hosts: [
          { host: "codex", code: "OK" },
          { host: "cursor", code: "NOT_RUNNING" },
        ],
      }),
    },
  );
  assert.equal(allPending.ok, true);
  assert.equal(allPending.status, "installed-pending-verify");
  assert.equal(allPending.guardianReady, false);
  assert.equal(allPending.pendingVerify, true);
  assert.deepEqual(allPending.pendingHosts, ["cursor"]);

  const allUnknown = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 0 }),
      diagnose: async () => ({
        hosts: [{ host: "codex", code: "FUTURE_UNKNOWN_STATE" }],
      }),
    },
  );
  assert.equal(allUnknown.ok, true);
  assert.equal(allUnknown.status, "installed-pending-verify");
  assert.equal(allUnknown.guardianReady, false);
  assert.deepEqual(allUnknown.unknownHosts, ["codex"]);

  for (const [code, expected] of [
    ["OK", "installed-pending-verify"], ["UNSUPPORTED", "installed-pending-verify"],
    ["CLIENT_CDP_DISABLED", "client-blocked"], ["MEDIA_FAILED", "partial-failed"],
  ]) {
    const mixed = await controlActions.executeRepairAction({ action: "install-all" }, {
      runAllInstallAsync: async () => ({ code: 0 }),
      diagnose: async () => ({ hosts: [{ host: "codex", code }, { host: "cursor", code: null }] }),
    });
    assert.equal(mixed.status, expected);
    assert.equal(mixed.guardianReady, false);
  }

  // Non-zero exit on install-all fails with diagnosis preserved.
  const allNonZero = await controlActions.executeRepairAction(
    { action: "install-all" },
    {
      runAllInstallAsync: async () => ({ code: 2 }),
      diagnose: async () => ({ hosts: [{ host: "codex", code: "OK" }] }),
    },
  );
  assert.equal(allNonZero.ok, false);
  assert.equal(allNonZero.status, "failed");
  assert.equal(allNonZero.guardianReady, false);
  assert.ok(allNonZero.diagnosis);
});

test("B02 aligned with a5e63154: in-app snapshots returns real snapshots array, accurately counts restore vs keep, and stays idempotent on repeat recover", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b02-inapp-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const imgA = path.join(root, "alpha.png");
  const imgB = path.join(root, "beta.png");
  await fsp.writeFile(imgA, TINY_PNG);
  await fsp.writeFile(imgB, TINY_PNG);

  const store = new core.BackgroundStore({ root: path.join(root, "codex-store") });
  await store.init();
  await store.commitImport({ type: "image", imagePath: imgA, source: "managed" });
  const themeA = await store.saveCurrentTheme("主题Alpha");
  await store.commitImport({ type: "image", imagePath: imgB, source: "managed" });
  const themeB = await store.saveCurrentTheme("主题Beta");

  // Under a5e63154, new deletes do not auto-accumulate permanent snapshots;
  // seed an existing legacy snapshot (matching upstream theme-recovery tests)
  // and then delete themeA.
  const snapId = await legacySnapshot(store);
  await store.deleteSavedTheme(themeA.id);
  const afterDelete = await store.listSavedThemes();
  assert.equal(afterDelete.some((x) => x.id === themeA.id), false);
  assert.equal(afterDelete.some((x) => x.id === themeB.id), true);

  // Verify listRecoverySnapshots returns real array (no numeric-key spread bug!).
  const directSnaps = await listRecoverySnapshots(store);
  assert.equal(Array.isArray(directSnaps), true);
  assert.equal(directSnaps.length, 1);
  assert.equal(directSnaps[0].snapshot, snapId);
  assert.equal(directSnaps[0].count, 2);
  assert.equal(directSnaps[0].restorableCount, 1);

  // Wire through in-app ControlCenterBackend using isolated store.
  const backend = core.createControlCenterBackend({
    host: "codex",
    desktopSrcDir,
    store,
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    loadDesktopModules: async () => ({
      runDoctor: async () => ({ hosts: [] }),
      formatDoctor: () => "",
      executeRepairAction: (req) => controlActions.executeRepairAction(req, {
        openStore: () => store,
        diagnose: async () => ({ hosts: [] }),
      }),
      openLibrary: () => store,
      relink: async () => ({}),
      recoverDeleted,
      listRecoverySnapshots,
    }),
  });

  // 1. In-app snapshots endpoint returns Array with accurate counts.
  const listRes = await backend.handle({ action: "snapshots", payload: { host: "codex" } });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.supported, true);
  assert.equal(Array.isArray(listRes.snapshots), true);
  assert.equal(listRes.snapshots.length, 1);
  assert.equal(listRes.snapshots[0].snapshot, snapId);
  assert.equal(listRes.snapshots[0].restorableCount, 1);

  // 2. First recover restores ONLY themeA (1 restore, 1 keep) without overwriting existing themeB.
  const rec1 = await backend.handle({ action: "recover", payload: { host: "codex", snapshot: snapId } });
  assert.equal(rec1.ok, true);
  assert.equal(rec1.recoveredCount, 1);
  assert.equal(rec1.keptCount, 1);
  assert.equal(rec1.noChange, false);
  const afterRecover = await store.listSavedThemes();
  assert.equal(afterRecover.some((x) => x.id === themeA.id && x.name === "主题Alpha"), true);
  assert.equal(afterRecover.some((x) => x.id === themeB.id && x.name === "主题Beta"), true);

  // 3. Second recover is idempotent: 0 restored, 2 kept, noChange=true!
  const rec2 = await backend.handle({ action: "recover", payload: { host: "codex", snapshot: snapId } });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.recoveredCount, 0);
  assert.equal(rec2.keptCount, 2);
  assert.equal(rec2.noChange, true);

  // 4. Partial failure reports ok:false, partial:true, and accurate counts.
  const partialFail = await controlActions.executeRepairAction(
    { action: "recover", host: "codex", snapshot: snapId },
    {
      openStore: () => store,
      diagnose: async () => ({ hosts: [] }),
      recoverTheme: async () => ({
        preview: false,
        items: [
          { id: "a", action: "restore" },
          { id: "b", action: "keep" },
          { id: "c", action: "failed" },
        ],
      }),
    },
  );
  assert.equal(partialFail.ok, false);
  assert.equal(partialFail.partial, true);
  assert.equal(partialFail.recoveredCount, 1);
  assert.equal(partialFail.keptCount, 1);
  assert.equal(partialFail.failedCount, 1);

  // 5. Empty library & unsupported state host (workbuddy) behave cleanly.
  const emptyStore = new core.BackgroundStore({ root: path.join(root, "empty-store") });
  await emptyStore.init();
  assert.deepEqual(await listRecoverySnapshots(emptyStore), []);
  assert.deepEqual(await listRecoverySnapshots({ stateFile: path.join(root, "state.json") }), []);
});

test("audit: install-all cannot claim ready or all-skipped on incomplete, duplicate or foreign host evidence", async (t) => {
  const full = ["codex", "dsh", "workbuddy", "cursor", "doubao", "doubaowork"].map(host => ({ host, code: "OK" }));
  for (const [label, rows] of [
    ["missing", full.slice(0, 5)],
    ["duplicate", [...full, full[0]]],
    ["foreign", [...full, { host: "unknown-host", code: "OK" }]],
    ["partial skipped", [{ host: "cursor", code: "NOT_INSTALLED" }]],
  ]) {
    await t.test(label, async () => {
      const result = await controlActions.executeRepairAction({ action: "install-all" }, {
        runAllInstallAsync: async () => ({ code: 0 }),
        diagnose: async () => ({ hosts: rows }),
      });
      assert.equal(result.guardianReady, false, label);
      assert.equal(result.status, "installed-pending-verify", label);
      assert.equal(result.pendingVerify, true, label);
    });
  }
});
