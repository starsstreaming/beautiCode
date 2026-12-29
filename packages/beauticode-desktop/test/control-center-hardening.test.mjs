import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONTROL_CENTER_UI_REV,
  buildControlCenterModalScript,
  createControlCenterBackend,
  resolveDesktopCliBin,
  resolveDesktopPackageSrcDir,
} from "../../core/dist/index.js";
import { executeRepairAction, launchHostInBackgroundMode } from "../src/control-actions.mjs";
import { writeControlCenterPackagePointer } from "../src/control-center-pointer.mjs";
import { desktopState } from "../src/theme-state.mjs";

const desktopSrcDir = fileURLToPath(new URL("../src", import.meta.url));

function findHeadlessBrowser() {
  const candidates = [
    process.env.BEAUTICODE_TEST_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

test("Review-1: backup & backup-config unify and detached spawn failures never report success", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-rev1-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const stateFile = path.join(root, "state.json");
  const originalContent = JSON.stringify({ wallpaper: "x.png", themes: [] });
  await fsp.writeFile(stateFile, originalContent);

  for (const act of ["backup", "backup-config"]) {
    const res = await executeRepairAction(
      { action: act, host: "cursor" },
      {
        env: { LOCALAPPDATA: root, XDG_DATA_HOME: root },
        platform: "darwin",
        home: root,
        openStore: () => ({ stateFile }),
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.action, "backup-config");
    assert.equal(res.backupFiles, 1);
    const backups = path.join(root, "Library", "Application Support", "beautiCode", "backups");
    assert.ok((await fsp.readdir(backups)).some(name => name.startsWith("emergency-cursor-")));
    assert.equal(await fsp.readFile(stateFile, "utf8"), originalContent);
  }

  const fakeLauncher = path.join(root, "launch.ps1");
  await fsp.writeFile(fakeLauncher, "# mock");
  await assert.rejects(
    () =>
      launchHostInBackgroundMode("cursor", {
        platform: "win32",
        launcher: fakeLauncher,
        spawnFn: () => {
          const ee = new EventEmitter();
          ee.unref = () => {};
          queueMicrotask(() => ee.emit("error", new Error("ENOENT")));
          return ee;
        },
      }),
    /无法启动快捷背景版进程/,
  );

  const failBackend = createControlCenterBackend({
    host: "codex",
    dataRoot: root, repairRoot: root,
    desktopSrcDir,
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    spawnDetached: () => {
      const ee = new EventEmitter();
      ee.unref = () => {};
      queueMicrotask(() => ee.emit("error", new Error("EACCES")));
      return ee;
    },
  });
  const repairFail = await failBackend.handle({ action: "repair", payload: { action: "install-all" } });
  assert.equal(repairFail.ok, false);
  assert.equal(repairFail.reconnecting, undefined);
  assert.equal((await failBackend.handle({ action: "repair-status" })).receipt?.state, "failed");
  assert.match(String(repairFail.error), /无法启动后台修复进程/);

  const okBackend = createControlCenterBackend({
    host: "codex",
    dataRoot: root, repairRoot: root,
    desktopSrcDir,
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    spawnDetached: () => {
      const ee = new EventEmitter();
      ee.pid = 4242;
      ee.unref = () => {};
      queueMicrotask(() => ee.emit("spawn"));
      return ee;
    },
  });
  const repairOk = await okBackend.handle({ action: "repair", payload: { action: "install-all" } });
  assert.equal(repairOk.ok, true);
  assert.equal(repairOk.reconnecting, true);
});

test("Review-4: desktop module loading retries after transient failure and deduplicates concurrent callers", async () => {
  let calls = 0;
  let releaseSecond;
  const secondStarted = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  let finishSecond;
  const secondGate = new Promise((resolve) => {
    finishSecond = resolve;
  });

  const backend = createControlCenterBackend({
    host: "codex",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    loadDesktopModules: async () => {
      calls += 1;
      if (calls === 1) throw new Error("transient import failure");
      releaseSecond();
      await secondGate;
      return {
        runDoctor: async () => ({ hosts: [] }),
        formatDoctor: () => "",
        executeRepairAction: async (req) => ({ ok: true, action: req.action }),
        openLibrary: () => ({}),
        relink: async () => ({}),
        recoverDeleted: async () => [],
        listRecoverySnapshots: async () => [],
      };
    },
  });

  const first = await backend.handle({ action: "snapshots", payload: { host: "codex" } });
  assert.equal(first.supported, false);
  assert.equal(calls, 1);

  const p2 = backend.handle({ action: "snapshots", payload: { host: "codex" } });
  const p3 = backend.handle({ action: "snapshots", payload: { host: "codex" } });
  await secondStarted;
  assert.equal(calls, 2, "concurrent callers must share one in-flight desktop module load");
  finishSecond();
  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(r2.supported, true);
  assert.equal(r3.supported, true);

  const r4 = await backend.handle({ action: "snapshots", payload: { host: "codex" } });
  assert.equal(r4.supported, true);
  assert.equal(calls, 2);
});

test("Review-5: WorkBuddy desktopState aligns Windows APPDATA, macOS Application Support, and Linux XDG", () => {
  const winWb = desktopState("workbuddy", undefined, {
    platform: "win32",
    env: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
    home: "C:\\Users\\demo",
  });
  assert.equal(winWb.stateFile, "C:\\Users\\demo\\AppData\\Roaming\\beauticode\\state.json");
  assert.equal(winWb.runner, "C:\\Users\\demo\\AppData\\Roaming\\beauticode\\wb-runner.pid");

  const macWb = desktopState("workbuddy", undefined, {
    platform: "darwin",
    env: {},
    home: "/Users/demo",
  });
  assert.equal(macWb.stateFile, "/Users/demo/Library/Application Support/beauticode/state.json");
  assert.equal(macWb.runner, "/Users/demo/Library/Application Support/beauticode/wb-runner.pid");

  const linuxXdgWb = desktopState("workbuddy", undefined, {
    platform: "linux",
    env: { XDG_CONFIG_HOME: "/home/demo/.xdg-cfg" },
    home: "/home/demo",
  });
  assert.equal(linuxXdgWb.stateFile, "/home/demo/.xdg-cfg/beauticode/state.json");

  const linuxDefaultWb = desktopState("workbuddy", undefined, {
    platform: "linux",
    env: {},
    home: "/home/demo",
  });
  assert.equal(linuxDefaultWb.stateFile, "/home/demo/.config/beauticode/state.json");
});

test("cross-host favorite/edit button parity and an in-place control center upgrade", async (t) => {
  const browser = findHeadlessBrowser();
  if (!browser) {
    t.skip("No headless Edge/Chromium binary found");
    return;
  }
  assert.ok(CONTROL_CENTER_UI_REV > 12);
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-rev36-edge-"));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
  });
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      ...(process.platform === "linux"
        ? [
            // Only isolated Linux CI fixtures need the runner-specific Chrome flags.
            ...(process.env.GITHUB_ACTIONS === "true"
              ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-crash-reporter",
            "--no-pings",
            "--mute-audio",
          ]
        : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < 4096) stderr += chunk;
  });
  t.after(async () => {
    try { child.kill(); } catch {}
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  let wsUrl = null;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((item) => item.type === "page");
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(wsUrl, `Headless browser CDP endpoint must become ready (exit=${child.exitCode}, stderr=${stderr.trim().slice(0, 300)})`);
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });
  let seq = 1;
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = seq++;
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === id) {
        ws.removeEventListener("message", onMsg);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });

  const modalScript = buildControlCenterModalScript({ host: "codex", transport: "binding" });
  const evalRes = await send("Runtime.evaluate", {
    expression: `(async () => {
      let oldDisposed = false;
      ${modalScript}
      window.__beauticodeControlCenterRev = 12;
      const dispose = window.__beauticodeControlCenterDispose;
      window.__beauticodeControlCenterDispose = () => { oldDisposed = true; dispose(); };

      window.__beauticodeControlCenter = (raw) => {
        const req = JSON.parse(raw);
        if (req.action === "library") {
          setTimeout(() => window.__beauticodeControlCenterReply(req.id, true, {
            ok: true, host: "codex", supportsSnapshots: true,
            themes: [
              { id: "cx1", host: "codex", hostLabel: "Codex", name: "本端主题", type: "image", current: true, builtin: false, local: true, favorite: false, tags: [], hasPreview: false, bytes: 100 },
              { id: "dsh1", host: "dsh", hostLabel: "DSH", name: "跨端DSH", type: "image", current: false, builtin: false, local: true, favorite: false, tags: [], hasPreview: false, bytes: 100 },
              { id: "wb1", host: "workbuddy", hostLabel: "WorkBuddy", name: "跨端WB", type: "image", current: false, builtin: false, local: true, favorite: false, tags: [], hasPreview: false, bytes: 100 },
            ],
          }), 0);
        } else if (req.action === "doctor") {
          setTimeout(() => window.__beauticodeControlCenterReply(req.id, true, { ok: true, report: { hosts: [] }, text: "" }), 0);
        }
      };

      const res = ${modalScript};
      window.BeauticodeControlCenter.open({ tab: "library" });
      await new Promise((r) => setTimeout(r, 40));

      return {
        res,
        oldDisposed,
        newRev: window.__beauticodeControlCenterRev,
        cxCanFav: Boolean(document.querySelector('[data-bcc-fav="cx1"]')),
        cxCanEdit: Boolean(document.querySelector('[data-bcc-edit="cx1"]')),
        dshCanFav: Boolean(document.querySelector('[data-bcc-fav="dsh1"]')),
        dshCanEdit: Boolean(document.querySelector('[data-bcc-edit="dsh1"]')),
        wbCanFav: Boolean(document.querySelector('[data-bcc-fav="wb1"]')),
        wbCanEdit: Boolean(document.querySelector('[data-bcc-edit="wb1"]')),
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  assert.equal(evalRes.exceptionDetails, undefined);
  const v = evalRes.result?.value;
  assert.equal(v.res, "ok");
  assert.equal(v.oldDisposed, true, "the previous modal must be disposed on hot-update");
  assert.equal(v.newRev, CONTROL_CENTER_UI_REV);
  assert.equal(v.cxCanFav, true);
  assert.equal(v.cxCanEdit, true);
  assert.equal(v.dshCanFav, true);
  assert.equal(v.dshCanEdit, true);
  assert.equal(v.wbCanFav, false, "cross-host state theme must NOT show doomed favorite button");
  assert.equal(v.wbCanEdit, false, "cross-host state theme must NOT show doomed edit button");
});

test("Packaged runtime resolution: Linux resolves beauticode-linux.mjs, Windows resolves beauticode-desktop.mjs, and pointer bridges installed guardians", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-pkg-resolve-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  // 1. Simulated packaged beauticode-linux (has bin/beauticode-linux.mjs, NO bin/beauticode-desktop.mjs).
  const linuxPkg = path.join(root, "beauticode-linux");
  await fsp.mkdir(path.join(linuxPkg, "bin"), { recursive: true });
  await fsp.mkdir(path.join(linuxPkg, "src"), { recursive: true });
  await fsp.writeFile(path.join(linuxPkg, "bin", "beauticode-linux.mjs"), "#!/usr/bin/env node\n", "utf8");
  await fsp.writeFile(path.join(linuxPkg, "src", "index.mjs"), "export {};\n", "utf8");
  await fsp.writeFile(path.join(linuxPkg, "src", "control-actions.mjs"), "export {};\n", "utf8");

  assert.equal(
    resolveDesktopCliBin(path.join(linuxPkg, "src"), "linux"),
    path.join(linuxPkg, "bin", "beauticode-linux.mjs"),
  );

  // 2. Simulated packaged beauticode-desktop (has bin/beauticode-desktop.mjs).
  const winPkg = path.join(root, "beauticode-desktop");
  await fsp.mkdir(path.join(winPkg, "bin"), { recursive: true });
  await fsp.mkdir(path.join(winPkg, "src"), { recursive: true });
  await fsp.writeFile(path.join(winPkg, "bin", "beauticode-desktop.mjs"), "#!/usr/bin/env node\n", "utf8");
  await fsp.writeFile(path.join(winPkg, "src", "index.mjs"), "export {};\n", "utf8");
  await fsp.writeFile(path.join(winPkg, "src", "control-actions.mjs"), "export {};\n", "utf8");

  assert.equal(
    resolveDesktopCliBin(path.join(winPkg, "src"), "win32"),
    path.join(winPkg, "bin", "beauticode-desktop.mjs"),
  );

  // 3. writeControlCenterPackagePointer writes an atomic pointer usable on both platforms.
  const localRoot = path.join(root, "user-local");
  const written = writeControlCenterPackagePointer({
    platform: "linux",
    home: root,
    env: { XDG_DATA_HOME: localRoot },
    srcDir: path.join(linuxPkg, "src"),
  });
  assert.ok(written && fs.existsSync(written));
  const parsed = JSON.parse(await fsp.readFile(written, "utf8"));
  assert.equal(parsed.srcDir, path.join(linuxPkg, "src"));
  assert.equal(parsed.cliPath, path.join(linuxPkg, "bin", "beauticode-linux.mjs"));

  // 4. Current workspace/package ancestor takes precedence over any stale external pointer.
  const resolved = resolveDesktopPackageSrcDir();
  assert.equal(path.resolve(resolved || ""), path.resolve(desktopSrcDir));
});

test("pointer rejects redirected application roots before creating any descendant", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-pointer-link-"));
  t.after(() => fsp.rm(root, {recursive:true, force:true}));
  const other = path.join(root, "other");
  await fsp.mkdir(other);
  const options = { platform: "linux", home: root, env: { XDG_DATA_HOME: root }, srcDir: desktopSrcDir };
  const app = path.join(root, "beautiCode");
  await fsp.symlink(other, app, process.platform === "win32" ? "junction" : "dir");
  assert.equal(writeControlCenterPackagePointer(options), null);
  assert.deepEqual(await fsp.readdir(other), []);
  await fsp.unlink(app);
  await fsp.mkdir(app);
  await fsp.symlink(other, path.join(app, "control-center"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(writeControlCenterPackagePointer(options), null);
  assert.deepEqual(await fsp.readdir(other), []);
});

test("detached repair results survive backend replacement and report only host outcomes", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-repair-receipt-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const exits = [];
  const src = path.join(root, "src");
  await fsp.mkdir(src);
  await fsp.mkdir(path.join(root, "bin"));
  await fsp.writeFile(path.join(src, "index.mjs"), "");
  await fsp.writeFile(path.join(root, "bin", "beauticode-desktop.mjs"), 'throw new Error("fixture only");');
  const fixture = path.join(src, "control-actions.mjs");
  await fsp.writeFile(fixture, `
    export async function executeRepairAction(request) {
      if (request.action === "install-host") {
        // The receipt may be readable before the detached child closes.
        setTimeout(() => {}, 350);
        return { ok:true, status:"ready", diagnosis:{hosts:[{host:request.host, code:"OK"}]} };
      }
      await new Promise(r => setTimeout(r, 200));
      return { ok:false, status:"partial-failed", diagnosis:{hosts:[
        {host:"codex",code:"OK",reason:"personal path"}, {host:"cursor",code:"GUARDIAN_FAILED"}]} };
    }`);
  const make = () => createControlCenterBackend({
    host:"codex", desktopSrcDir:src, dataRoot:root, repairRoot:root,
    spawnDetached: (exe, args, options) => {
      assert.equal(args[1], pathToFileURL(fixture).href);
      assert.equal(options.cwd, path.join(root, "bin"));
      const child = spawn(exe, args, options);
      exits.push(new Promise(resolve => child.once("close", resolve)));
      return child;
    },
  });
  for (const action of ["install-all", "install-host"]) {
    const start = await make().handle({action:"repair",payload:{action,host:"codex"}});
    assert.equal(start.reconnecting, true, action + JSON.stringify(start));
    const replacement = make();
    const read = async () => (await replacement.handle({action:"repair-status"})).receipt;
    let receipt = await read();
    if (action === "install-all") {
      assert.equal(receipt.state, "pending");
      const duplicate = await replacement.handle({action:"repair",payload:{action}});
      assert.equal(duplicate.ok, false);
    }
    for (let i = 0; i < 160 && receipt.state === "pending"; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      receipt = await read();
    }
    assert.equal(receipt.state, action === "install-all" ? "partial-failed" : "ready");
    assert.deepEqual(receipt.hosts.map(row => row.code), action === "install-all" ? ["OK","GUARDIAN_FAILED"] : ["OK"]);
    assert.doesNotMatch(JSON.stringify(receipt), /personal path/);
  }
  // The production backend unrefs both children. A bare Promise waiting for
  // their close events cannot keep this test process alive after the last read.
  let deadline;
  try {
    const closed = await Promise.race([
      Promise.all(exits),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Repair fixture did not exit")), 10_000);
      }),
    ]);
    assert.deepEqual(closed, [0, 0]);
  } finally {
    clearTimeout(deadline);
  }
});
