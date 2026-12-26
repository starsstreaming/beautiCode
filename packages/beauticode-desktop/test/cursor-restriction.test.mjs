import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyDoctor, createDoctor } from "../src/doctor.mjs";
import { inspectCursorCdpRestriction } from "../src/doctor-files.mjs";

function isolatedWindows(local, programFiles = path.join(local, "pf")) {
  return {LOCALAPPDATA: local, ProgramFiles: programFiles, "ProgramFiles(x86)": path.join(local, "pf-x86")};
}

const visible = {
  supported: true, detected: true, bundleReady: true, configured: true,
  state: "presentation-unverified", guardian: "running", client: "running", cdp: "connected",
  entry: true, stage: true, style: true, anchor: true, selected: true,
  media: true, mediaVisible: true, occluded: false, unverifiable: false,
  theme: "present", runtime: "matched",
};

test("Doctor detects Cursor 3.x final release builds that disable debugger switches", t => {
  assert.equal(classifyDoctor({ ...visible, cdpBlockedByClient: true }), "CLIENT_CDP_DISABLED");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-cursor-cdp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const local = path.join(root, "local");
  const cursorDir = path.join(root, "cursor");
  const exe = path.join(cursorDir, "Cursor.exe");
  fs.mkdirSync(path.join(cursorDir, "resources", "app", "out"), { recursive: true });
  fs.mkdirSync(path.join(local, "beautiCode", "hosts", "cursor"), { recursive: true });
  fs.writeFileSync(exe, "stub");
  fs.writeFileSync(
    path.join(local, "beautiCode", "hosts", "cursor", "executable.json"),
    JSON.stringify({ schema: "beauticode.host-executable/v1", host: "cursor", path: exe }),
  );
  fs.writeFileSync(path.join(cursorDir, "resources", "app", "package.json"), JSON.stringify({ name: "Cursor", version: "3.36.4" }));
  fs.writeFileSync(
    path.join(cursorDir, "resources", "app", "out", "main.js"),
    `function err(e,t){return t+" can't start with "+e+". Release builds don't allow debugger switches."};const flags=["remote-debugging-port"];`,
  );
  const res = inspectCursorCdpRestriction({ env: isolatedWindows(local), home: root, platform: "win32" });
  assert.deepEqual(res, { cdpBlockedByClient: true, clientVersion: "3.36.4" });
});

test("A06 + rework: Cursor CDP restriction excludes 2.x, dev/rc/preview prereleases, unknown version, multi-install and live CDP", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-a06-cursor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blockMain = `if (isRelease) { throw new Error("Release builds don't allow debugger switches: remote-debugging-port"); }`;
  const makeInstall = (dir, { version, product } = {}) => {
    const exe = path.join(dir, "Cursor.exe");
    fs.mkdirSync(path.join(dir, "resources", "app", "out"), { recursive: true });
    fs.writeFileSync(exe, "stub");
    fs.writeFileSync(path.join(dir, "resources", "app", "out", "main.js"), blockMain);
    if (version !== undefined) {
      fs.writeFileSync(path.join(dir, "resources", "app", "package.json"), JSON.stringify({ name: "Cursor", version }));
    }
    if (product !== undefined) {
      fs.writeFileSync(path.join(dir, "resources", "app", "product.json"), JSON.stringify(product));
    }
    return exe;
  };
  const pin = (local, exe) => {
    const dir = path.join(local, "beautiCode", "hosts", "cursor");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "executable.json"),
      JSON.stringify({ schema: "beauticode.host-executable/v1", host: "cursor", path: exe }),
    );
  };

  // 1. Legacy 2.8.1 with conditional branch strings -> NOT CLIENT_CDP_DISABLED.
  const local281 = path.join(root, "l-281");
  pin(local281, makeInstall(path.join(root, "cursor-281"), { version: "2.8.1" }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(local281), home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "2.8.1" },
  );

  // 2. All semver prereleases (-dev.1, -rc.1, -preview.2) preserve full version string and stay NOT CLIENT_CDP_DISABLED.
  for (const preVer of ["3.2.0-dev.1", "3.2.1-rc.1", "3.2.1-preview.2"]) {
    const localPre = path.join(root, `l-${preVer}`);
    pin(localPre, makeInstall(path.join(root, `cursor-${preVer}`), { version: preVer }));
    assert.deepEqual(
      inspectCursorCdpRestriction({ env: isolatedWindows(localPre), home: root, platform: "win32" }),
      { cdpBlockedByClient: false, clientVersion: preVer },
      preVer,
    );
  }
  const localDevProd = path.join(root, "l-dev-prod");
  pin(localDevProd, makeInstall(path.join(root, "cursor-dev-prod"), { version: "3.2.0", product: { quality: "preview" } }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(localDevProd), home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "3.2.0" },
  );

  // 3. Unknown version -> NOT CLIENT_CDP_DISABLED (keep read-only probe).
  const localUnknown = path.join(root, "l-unknown");
  pin(localUnknown, makeInstall(path.join(root, "cursor-unknown"), {}));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(localUnknown), home: root, platform: "win32" }),
    { cdpBlockedByClient: false },
  );

  // 4. Multi-install (unpinned: 3.36.4 in LOCALAPPDATA + usable 2.8.1 in ProgramFiles) -> inconclusive (false).
  const multiLocal = path.join(root, "multi-local");
  const multiPf = path.join(root, "multi-pf");
  makeInstall(path.join(multiLocal, "Programs", "cursor"), { version: "3.36.4" });
  makeInstall(path.join(multiPf, "Cursor"), { version: "2.8.1" });
  assert.deepEqual(
    inspectCursorCdpRestriction({
      env: { LOCALAPPDATA: multiLocal, ProgramFiles: multiPf, "ProgramFiles(x86)": path.join(root, "empty-x86") },
      home: root,
      platform: "win32",
    }),
    { cdpBlockedByClient: false },
  );

  // 5. Live CDP connection overrides static 3.x restriction in runDoctor without spawning Cursor.
  const local336 = path.join(root, "l-336");
  pin(local336, makeInstall(path.join(root, "cursor-336"), { version: "3.36.4" }));
  const doctorWithConnected = createDoctor({
    hosts: ["cursor"],
    defaultOptions: () => ({ platform: "win32", home: root, env: isolatedWindows(local336) }),
    detectHostAvailability: () => ({ available: true, reason: "detected" }),
    getHostStatus: () => ({ installed: true, runtimeReady: true, missingRuntime: [] }),
    runHostHealth: async () => visible,
  });
  const liveReport = await doctorWithConnected("cursor");
  assert.equal(liveReport.hosts[0].evidence.cdp, "connected");
  assert.equal(liveReport.hosts[0].evidence.cdpBlockedByClient, false);
  assert.notEqual(liveReport.hosts[0].code, "CLIENT_CDP_DISABLED");
  assert.equal(liveReport.hosts[0].code, "RUNTIME_MISSING");

  // 6. Confirmed 3.36.4 release build when NOT connected still reports CLIENT_CDP_DISABLED.
  const doctorWithMissingCdp = createDoctor({
    hosts: ["cursor"],
    defaultOptions: () => ({ platform: "win32", home: root, env: isolatedWindows(local336) }),
    detectHostAvailability: () => ({ available: true, reason: "detected" }),
    getHostStatus: () => ({ installed: false, runtimeReady: true, missingRuntime: [] }),
    runHostHealth: async () => { assert.fail("unconfigured host must not run health probe"); },
  });
  const blockedReport = await doctorWithMissingCdp("cursor");
  assert.equal(blockedReport.hosts[0].code, "CLIENT_CDP_DISABLED");
  assert.equal(blockedReport.hosts[0].evidence.clientVersion, "3.36.4");

  // 7. v5n A06: prerelease + build metadata stays inconclusive & preserves full preferred version;
  //    final release + build metadata (no prerelease) still counts as final release;
  //    unparseable package.json version must NEVER fall back to product.json's 3.2.1;
  //    conflicting package.json vs product.json metadata stays inconclusive.
  const localRcBuild = path.join(root, "l-rc-build");
  pin(localRcBuild, makeInstall(path.join(root, "cursor-rc-build"), {
    version: "3.2.1-rc.1+build.5",
    product: { version: "3.2.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(localRcBuild), home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "3.2.1-rc.1+build.5" },
  );

  const localFinalBuild = path.join(root, "l-final-build");
  pin(localFinalBuild, makeInstall(path.join(root, "cursor-final-build"), {
    version: "3.2.1+build.5",
    product: { version: "3.2.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(localFinalBuild), home: root, platform: "win32" }),
    { cdpBlockedByClient: true, clientVersion: "3.2.1+build.5" },
  );

  const localUnparseable = path.join(root, "l-unparseable");
  pin(localUnparseable, makeInstall(path.join(root, "cursor-unparseable"), {
    version: "nightly 2026-12-25",
    product: { version: "3.2.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(localUnparseable), home: root, platform: "win32" }),
    { cdpBlockedByClient: false },
  );

  const localConflicting = path.join(root, "l-conflicting");
  pin(localConflicting, makeInstall(path.join(root, "cursor-conflicting"), {
    version: "3.2.1",
    product: { version: "3.2.1-rc.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: isolatedWindows(localConflicting), home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "3.2.1" },
  );

  for (const [index, [version, productVersion, blocked]] of [
    ["3.2.1+build..5", "3.2.1", false], ["03.2.1", "3.2.1", false],
    ["3.2.1-01", "3.2.1", false], [321, "3.2.1", false], [null, "3.2.1", false],
    ["3.2.1", "3.1.0", false], ["3.2.1", "3.2.2", false],
    ["3.2.1+build.005", "3.2.1", true], [undefined, "3.2.1", true],
  ].entries()) {
    const local = path.join(root, "semver-" + index);
    pin(local, makeInstall(path.join(local, "Cursor"), { version, product: { version: productVersion } }));
    const result = inspectCursorCdpRestriction({ env: isolatedWindows(local), home: root, platform: "win32" });
    assert.equal(result.cdpBlockedByClient, blocked, JSON.stringify([version, productVersion]));
    if (version === "3.2.1-01" || version === 321 || version === null) assert.equal(result.clientVersion, undefined);
  }

  // 8. Symlinked Linux binary (e.g. /usr/bin/cursor -> <bundle>/bin/cursor) resolves bundle via realpath.
  const bundleRoot = path.join(root, "linux-cursor-bundle");
  const realBin = path.join(bundleRoot, "bin", "cursor");
  fs.mkdirSync(path.join(bundleRoot, "bin"), { recursive: true });
  fs.mkdirSync(path.join(bundleRoot, "resources", "app", "out"), { recursive: true });
  fs.writeFileSync(realBin, "stub");
  fs.writeFileSync(path.join(bundleRoot, "resources", "app", "out", "main.js"), blockMain);
  fs.writeFileSync(path.join(bundleRoot, "resources", "app", "package.json"), JSON.stringify({ name: "Cursor", version: "3.2.1" }));
  const fakeSymlink = path.join(root, "fake-usr-bin", "cursor");
  const linuxRes = inspectCursorCdpRestriction({
    env: { BEAUTICODE_CURSOR_EXECUTABLE: fakeSymlink, XDG_DATA_HOME: path.join(root, "xdg-symlink") },
    home: root,
    platform: "linux",
    exists: (p) => p === fakeSymlink || p === realBin,
    realpath: (p) => (p === fakeSymlink ? realBin : p),
  });
  assert.deepEqual(linuxRes, { cdpBlockedByClient: true, clientVersion: "3.2.1" });
});

test("opaque Cursor install does not inherit a different release bundle's hard CDP block", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-opaque-cursor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const local = path.join(root, "Local");
  const pf = path.join(root, "Programs");
  const good = path.join(local, "Programs", "cursor");
  const opaque = path.join(pf, "Cursor");
  fs.mkdirSync(path.join(good, "resources", "app", "out"), { recursive: true });
  fs.mkdirSync(opaque, { recursive: true });
  fs.writeFileSync(path.join(good, "Cursor.exe"), "stub");
  fs.writeFileSync(path.join(good, "resources", "app", "out", "main.js"), "Release builds don't allow debugger switches: remote-debugging-port");
  fs.writeFileSync(path.join(good, "resources", "app", "package.json"), '{"version":"3.36.4"}');
  const opts = { platform: "win32", env: isolatedWindows(local, pf), home: root };
  assert.equal(inspectCursorCdpRestriction(opts).cdpBlockedByClient, true);
  const exe = path.join(opaque, "Cursor.exe");
  fs.writeFileSync(exe, "stub");
  assert.deepEqual(inspectCursorCdpRestriction(opts), { cdpBlockedByClient: false }, "distinct uninspectable installation");
  const pin = path.join(local, "beautiCode", "hosts", "cursor");
  fs.mkdirSync(pin, { recursive: true });
  fs.writeFileSync(path.join(pin, "executable.json"), JSON.stringify({ schema:"beauticode.host-executable/v1", host:"cursor", path:exe }));
  assert.deepEqual(inspectCursorCdpRestriction(opts), { cdpBlockedByClient: false }, "effective pinned executable");
});

test('two separately backed case-sensitive Cursor installations stay inconclusive', t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'bc-mounts-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const aliases=new Map();
  const roots=new Map();
  for(const [id,name,version] of [['A','Cursor','3.1.0'],['B','cursor','2.8.1']]){
    const root=path.join(tmp,id);
    const alias=path.join(tmp,'mount',name);
    fs.mkdirSync(path.join(root,'resources','app','out'),{recursive:true});
    fs.writeFileSync(path.join(root,'cursor'),'');
    fs.writeFileSync(path.join(root,'resources','app','out','main.js'),"Release builds don't allow debugger switches: remote-debugging-port");
    fs.writeFileSync(path.join(root,'resources','app','package.json'),JSON.stringify({version}));
    aliases.set('/opt/'+name+'/cursor',path.join(alias,'cursor'));roots.set(alias,root);
  }
  const project = p=>{
    if(typeof p==='string')for(const [alias,root] of roots)if(p.startsWith(alias+path.sep))return root+p.slice(alias.length);
    return p;
  };
  for(const method of ['lstatSync','openSync','readFileSync']){
    const real=fs[method];
    t.mock.method(fs,method,(p,...rest)=>real(project(p),...rest));
  }
  const result=inspectCursorCdpRestriction({platform:'linux',env:{},home:tmp,exists:p=>aliases.has(p),realpath:p=>aliases.get(p)});
  assert.equal(result.cdpBlockedByClient,false);
});

for (const source of ["saved candidate", "multiple registrations"]) {
  test("a usable Cursor is not masked by a restricted " + source, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-multiple-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const local = path.join(home, "local"), env = isolatedWindows(local);
    const pinned = source === "saved candidate";
    const main = path.join(local, "Programs", "cursor"), other = path.join(home, "custom");
    for (const [dir, version] of [[main, pinned ? "2.8.1" : "3.1.0"], [other, pinned ? "3.1.0" : "2.8.1"]]) {
      const app = path.join(dir, "resources", "app");
      fs.mkdirSync(path.join(app, "out"), { recursive: true });
      fs.writeFileSync(path.join(dir, "Cursor.exe"), "stub");
      fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({version}));
      fs.writeFileSync(path.join(app, "out", "main.js"), "Release builds don't allow debugger switches: remote-debugging-port");
    }
    const options = { home, env, platform: "win32" };
    if (pinned) {
      const dest = path.join(local, "beautiCode", "hosts", "cursor");
      fs.mkdirSync(dest, {recursive:true});
      fs.writeFileSync(path.join(dest, "executable.json"), JSON.stringify({
        schema:"beauticode.host-executable/v1",host:"cursor",path:path.join(other, "Cursor.exe"),
      }));
    } else {
      const aliases = new Map([["C:\\Shared\\Cursor.exe", path.join(main,"Cursor.exe")],
        ["D:\\Custom\\Cursor.exe", path.join(other,"Cursor.exe")]]);
      options.queryRegistered = () => [...aliases.keys()].map(DisplayIcon => ({DisplayName:"Cursor", DisplayIcon}));
      options.exists = file => aliases.has(file) || fs.existsSync(file);
      // Use real installer locations on Windows and virtual Windows paths on POSIX.
      if (process.platform === "win32") options.realpath = file => aliases.get(file) || file;
      else {
        options.realpath = file => file;
        for (const method of ["lstatSync", "openSync", "readFileSync"]) {
          const real = fs[method];
          t.mock.method(fs, method, (p, ...args) => {
            for (const [alias, target] of aliases) {
              const root = path.win32.dirname(alias);
              if (typeof p === "string" && p.startsWith(root + "/")) p = path.dirname(target) + p.slice(root.length);
            }
            return real(p, ...args);
          });
        }
      }
    }
    assert.equal(inspectCursorCdpRestriction(options).cdpBlockedByClient, false);
  });
}

test("Doubao falls back to the verified root when the nested executable resolves elsewhere", async () => {
  const {resolveRegisteredExecutable} = await import("../src/windows-host-install.mjs");
  const root = "D:\\Apps\\Doubao";
  assert.equal(resolveRegisteredExecutable("doubao", {
    query: () => [{DisplayName:"Doubao", InstallLocation:root}],
    exists: () => true,
    realpath: file => file.includes("\\app\\") ? root + "\\Other.exe" : file,
  }), root + "\\Doubao.exe");
});

test("Doctor never probes network, redirected or non-file saved Cursor executable records", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-record-check-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const local = path.join(home,"local");
  const recordDir = path.join(local,"beautiCode","hosts","cursor");
  fs.mkdirSync(recordDir,{recursive:true});
  const record = file => fs.writeFileSync(path.join(recordDir,"executable.json"), JSON.stringify({
    schema:"beauticode.host-executable/v1",host:"cursor",path:file,
  }));
  const options = {home,env:isolatedWindows(local),platform:"win32"};
  for (const file of ["//server/share/Cursor.exe","//?/UNC/server/share/Cursor.exe","//./D:/Cursor.exe"]) {
    record(file);
    const lookups = [];
    inspectCursorCdpRestriction({...options,
      exists:p=>{lookups.push(p);return false;},
      realpath:p=>{lookups.push(p);return p;}});
    assert.equal(lookups.includes(file), false);
  }
  const folder = path.join(home,"program");
  const exe = path.join(folder,"Cursor.exe");
  const app = path.join(folder,"resources","app");
  fs.mkdirSync(path.join(app,"out"),{recursive:true});
  fs.writeFileSync(path.join(app,"out","main.js"),"Release builds don't allow debugger switches: remote-debugging-port");
  fs.writeFileSync(path.join(app,"package.json"),'{"version":"3.36.4"}');
  record(exe);
  fs.mkdirSync(exe);
  assert.notEqual(inspectCursorCdpRestriction(options).cdpBlockedByClient,true);
  fs.rmdirSync(exe);
  fs.writeFileSync(exe,"stub");
  for (const other of [path.join(folder,"Other.exe"),"//server/share/Cursor.exe"]) {
    const result = inspectCursorCdpRestriction({...options,realpath:p=>p===exe ? other : p});
    assert.notEqual(result.cdpBlockedByClient,true);
  }
  assert.equal(inspectCursorCdpRestriction(options).cdpBlockedByClient,true);
  const linked = path.join(home,"linked");
  fs.symlinkSync(folder,linked,process.platform==="win32"?"junction":"dir");
  record(path.join(linked,"Cursor.exe"));
  assert.notEqual(inspectCursorCdpRestriction(options).cdpBlockedByClient,true);
});

test("the native Cursor probe bounds unresponsive reads without exposing paths on argv", {skip: process.platform !== "win32"}, async () => {
  const {probeCursorCdpRestriction} = await import("../src/doctor-files.mjs");
  const result = probeCursorCdpRestriction({platform:"win32",home:"private-user-path",env:{}}, (_node, args, options) => {
    assert.equal(args.includes("private-user-path"), false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 4000);
    return {error: Object.assign(new Error("timeout"), {code: "ETIMEDOUT"}), status: null};
  });
  assert.deepEqual(result, {});
});
