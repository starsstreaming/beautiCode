import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { OnlineSkinInstallError, SKIN_CENTER_ORIGIN, createControlCenterBackend, installApprovedSkinToStateHost, listApprovedSkins, markNotCommittedError, reconcilePendingOnlineInstalls } from "../dist/index.js";
import { makeMockFetch, VALID_PNG, VALID_PNG_V2 } from "./fixtures/skin-catalog.js";
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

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

  // Invalid input must not expand the image/video filter contract.
  const invalid = await backend.handle({ action: "online-catalog", payload: { q: " sky ", type: "scene" } });
  assert.equal(invalid.ok, true);
  const filtered = new URL(urls[3]);
  assert.equal(filtered.searchParams.get("q"), "sky");
  assert.equal(filtered.searchParams.has("type"), false);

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
  assert.equal(report.preserved, 1);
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

test("versioned media remains readable when a legacy writer replaces its fixed path", async t => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-downgrade-"));
  t.after(() => fsp.rm(dataDir, { recursive: true, force: true }));
  let selected;
  await assert.rejects(installApprovedSkinToStateHost({
    dataDir, skinId: "skin-12345678", fetchImpl: makeMockFetch().fetchImpl, versionedTarget: true,
    apply: async ({ file }) => { selected = file; throw new Error("receipt lost"); },
  }), e => e.pendingVerify);
  await fsp.writeFile(path.join(dataDir, "themes", "skin-12345678.png"), VALID_PNG_V2);
  assert.deepEqual(await fsp.readFile(selected), VALID_PNG);
  assert.equal((await reconcilePendingOnlineInstalls({ dataDir, activeWallpaper: selected })).preserved, 1);
});
