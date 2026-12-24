import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { serveManager } from "../src/theme-server.mjs";
import {
  createEmergencyBackup,
  executeRepairAction,
  isLoopbackControlCenterUrl,
  openUrlInBrowser,
} from "../src/control-actions.mjs";
import { installControlCenterShortcut, writeControlCenterLauncher } from "../src/quick-shortcuts.mjs";
import { openLibrary } from "../src/theme-library.mjs";
import { launchControlCenter, openControlCenter } from "../../core/dist/index.js";

const cli = fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url));

test("isLoopbackControlCenterUrl accepts only private loopback token URLs", () => {
  const token = "a".repeat(48);
  assert.equal(isLoopbackControlCenterUrl(`http://127.0.0.1:45678/${token}/`), true);
  assert.equal(isLoopbackControlCenterUrl(`http://127.0.0.1:45678/${token}/#host=codex`), true);
  assert.equal(isLoopbackControlCenterUrl(`https://example.com/${token}/`), false);
  assert.equal(isLoopbackControlCenterUrl(`http://127.0.0.1:45678/short/`), false);
  assert.equal(isLoopbackControlCenterUrl(`http://127.0.0.1:45678/${token}/;calc.exe`), false);
  assert.throws(() => openUrlInBrowser("https://evil.test/"), /控制中心/);
});

test("serveManager supports multi-host library switching, ping, snapshots and guarded repair", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-cc-server-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const stores = {
    codex: openLibrary("codex", path.join(root, "codex")),
    cursor: openLibrary("cursor", path.join(root, "cursor")),
  };
  const calls = [];
  const diagnosis = {
    schema: "beauticode.doctor/v1",
    version: "1.1.0-rc.0",
    node: "24",
    hosts: [{ host: "codex", code: "OK", reason: "ok", advice: "none", evidence: {} }],
  };
  const { server, url } = await serveManager(stores.codex, "codex", {
    readOnly: false,
    customRoot: false,
    diagnose: async () => diagnosis,
    openHostStore: host => stores[host] || openLibrary(host, path.join(root, host)),
    repairAction: async (req) => {
      calls.push(req);
      return { ok: true, action: req.action, host: req.host, message: "修复成功", diagnosis };
    },
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = new URL(url);
  const origin = base.origin;

  const ping = await fetch(new URL("ping", url));
  assert.equal(ping.status, 200);
  const pingJson = await ping.json();
  assert.equal(pingJson.ok, true);
  assert.equal(pingJson.controlCenter, true);

  const cursorLib = await fetch(new URL("library?host=cursor", url));
  assert.equal(cursorLib.status, 200);
  const cursorJson = await cursorLib.json();
  assert.equal(cursorJson.host, "cursor");
  assert.equal(cursorJson.multiHost, true);

  // Repair without Origin must be rejected (405 or 403).
  const noOrigin = await fetch(new URL("repair", url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "install-host", host: "codex" }),
  });
  assert.ok([403, 405].includes(noOrigin.status));

  // Same-origin JSON POST succeeds.
  const repairRes = await fetch(new URL("repair", url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ action: "install-host", host: "codex" }),
  });
  assert.equal(repairRes.status, 200);
  const repairJson = await repairRes.json();
  assert.equal(repairJson.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { action: "install-host", host: "codex" });

  // Read-only server must reject repair and snapshots.
  const ro = await serveManager(stores.codex, "codex", { readOnly: true, customRoot: false, diagnose: async () => diagnosis });
  t.after(() => new Promise(resolve => ro.server.close(resolve)));
  const roOrigin = new URL(ro.url).origin;
  const roRepair = await fetch(new URL("repair", ro.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: roOrigin },
    body: JSON.stringify({ action: "install-all" }),
  });
  assert.equal(roRepair.status, 405);
  const roSnaps = await fetch(new URL("snapshots", ro.url));
  assert.equal(roSnaps.status, 403);
});

test("executeRepairAction handles install, quick-launch, pick-relink, recover and emergency backup", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-cc-actions-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const diagnosis = { schema: "beauticode.doctor/v1", hosts: [] };

  const allRes = await executeRepairAction({ action: "install-all" }, {
    runAllInstallAsync: async () => ({ code: 0 }),
    diagnose: async () => diagnosis,
  });
  assert.equal(allRes.ok, true);

  const hostRes = await executeRepairAction({ action: "install-host", host: "codex" }, {
    runHostInstallAsync: async () => ({ code: 0 }),
    diagnose: async () => diagnosis,
  });
  assert.equal(hostRes.ok, true);

  let relinkArgs;
  const relinkRes = await executeRepairAction({ action: "pick-relink", host: "codex", id: "t-1", kind: "image" }, {
    pickMedia: async () => ({ cancelled: false, path: path.join(root, "wall.png") }),
    openStore: () => ({}),
    relinkTheme: async (_store, host, opts) => { relinkArgs = { host, opts }; },
    diagnose: async () => diagnosis,
  });
  assert.equal(relinkRes.relinked, true);
  assert.equal(relinkArgs.opts.confirm, true);
  assert.deepEqual(relinkArgs.opts.ids, ["t-1"]);

  const stateFile = path.join(root, "state.json");
  await fsp.writeFile(stateFile, "{ broken");
  const backup = await createEmergencyBackup("cursor", {
    env: { LOCALAPPDATA: root, XDG_DATA_HOME: root },
    store: { stateFile },
  });
  assert.equal(backup.ok, true);
  assert.equal(backup.backupFiles, 1);
  assert.equal(await fsp.readFile(stateFile, "utf8"), "{ broken");

  await assert.rejects(() => executeRepairAction({ action: "install-host", host: "unknown" }), /未知客户端/);
  await assert.rejects(() => executeRepairAction({ action: "wipe-everything", host: "codex" }), /不支持/);
});

test("control center launcher and shortcut creation succeed idempotently", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-cc-shortcut-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const programsDir = path.join(root, "Programs");
  const first = installControlCenterShortcut({
    localAppData: root,
    programsDir,
    home: root,
    platform: process.platform === "win32" ? "win32" : "linux",
  });
  assert.equal(first.outcome, "created");
  assert.equal(fs.existsSync(first.path), true);
  assert.equal(fs.existsSync(first.launcher), true);
  const second = installControlCenterShortcut({
    localAppData: root,
    programsDir,
    home: root,
    platform: process.platform === "win32" ? "win32" : "linux",
  });
  assert.equal(second.outcome, "present");
});

test("launchControlCenter prefers installed stable launcher and falls back cleanly", t => {
  const calls = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-cc-core-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launcher = writeControlCenterLauncher({
    localAppData: root,
    home: root,
    platform: process.platform === "win32" ? "win32" : "linux",
  });
  const res = launchControlCenter("cursor", {
    env: { LOCALAPPDATA: root, XDG_DATA_HOME: root, WINDIR: process.env.WINDIR || "C:\\Windows" },
    home: root,
    spawnFn: (cmd, args) => {
      calls.push({ cmd, args });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes(launcher));
  assert.ok(calls[0].args.includes("cursor"));
});

test("openControlCenter opens live Control Center directly via Start-Process when already running", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-cc-open-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const token = "b".repeat(48);
  const baseUrl = `http://127.0.0.1:54321/${token}/`;
  const stateDir = path.join(root, "beautiCode");
  await fsp.mkdir(stateDir, { recursive: true });
  await fsp.writeFile(path.join(stateDir, "control-center.json"), JSON.stringify({ pid: 999, url: baseUrl }));
  const spawned = [];
  const res = await openControlCenter("codex", {
    platform: "win32",
    env: { LOCALAPPDATA: root, WINDIR: "C:\\Windows" },
    home: root,
    fetchFn: async (u) => {
      assert.equal(u, `${baseUrl}ping`);
      return { ok: true, json: async () => ({ ok: true, controlCenter: true }) };
    },
    spawnFn: (cmd, args) => {
      spawned.push({ cmd, args });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.reused, true);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].cmd, /powershell\.exe$/i);
  assert.match(spawned[0].args.join(" "), new RegExp(`Start-Process -FilePath '${baseUrl}#host=codex'`));
});

test("beauticode-desktop ui --help documents the unified Control Center", () => {
  const res = spawnSync(process.execPath, [cli, "ui", "--help"], { encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /beauticode-desktop ui/);
  assert.match(res.stdout, /控制中心/);
});
