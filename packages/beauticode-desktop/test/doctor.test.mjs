import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HOSTS, getHostStatus, parseCommand, runDoctor } from "../src/index.mjs";
import { classifyDoctor, createDoctor, doctorExitCode, formatDoctor } from "../src/doctor.mjs";
import { inspectCursorCdpRestriction, inspectDoctorFiles } from "../src/doctor-files.mjs";
import { inspectMedia } from "../src/doctor-media.mjs";

const visible = {
  supported: true, detected: true, bundleReady: true, configured: true,
  state: "presentation-unverified", guardian: "running", client: "running", cdp: "connected",
  entry: true, stage: true, style: true, anchor: true, selected: true,
  media: true, mediaVisible: true, occluded: false, unverifiable: false,
  theme: "present", runtime: "matched",
};

test("Doctor only accepts one known host and one output format", () => {
  for (const host of HOSTS) {
    assert.deepEqual(parseCommand(["doctor", "--json", "--host", host]), { kind: "doctor", format: "json", host });
  }
  for (const args of [["--host"], ["--host", "all"], ["--host", "codex", "--host", "dsh"],
    ["--markdown", "--json"], ["--json", "--json"], ["--fix"]]) {
    assert.throws(() => parseCommand(["doctor", ...args]), /doctor/);
  }
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url)),
    "doctor", "--host", "secret-client"], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 2);
  assert.doesNotMatch(result.stderr, /secret-client/);
});

test("evidence precedence distinguishes unavailable, failed, cleared and unverified backgrounds", () => {
  for (const [patch, code] of [
    [{}, "OK"], [{ theme: "absent" }, "UNVERIFIED"], [{ supported: false }, "UNSUPPORTED"], [{ detected: false }, "NOT_INSTALLED"],
    [{ configured: false }, "NOT_CONFIGURED"], [{ bundleReady: false }, "RUNTIME_MISSING"],
    [{ runtime: "missing" }, "RUNTIME_MISSING"], [{ runtime: "invalid" }, "CONFIG_INVALID"],
    [{ runtime: "different" }, "RUNTIME_DIFFERENT"], [{ state: "conflict" }, "CONFIG_INVALID"],
    [{ theme: "invalid" }, "CONFIG_INVALID"], [{ theme: "missing" }, "MEDIA_MISSING"],
    [{ theme: "invalid-media" }, "MEDIA_FAILED"], [{ state: "media-not-ready" }, "MEDIA_FAILED"],
    [{ client: "closed" }, "NOT_RUNNING"], [{ guardian: "not-running" }, "GUARDIAN_FAILED"],
    [{ state: "host-ui-updated" }, "UI_CHANGED"], [{ style: false }, "INJECTION_FAILED"],
    [{ state: "cdp-missing" }, "STARTING"], [{ client: "ambiguous" }, "UNVERIFIED"],
    [{ selected: false }, "RESTORE_FAILED"], [{ mediaVisible: false }, "OCCLUDED"],
    [{ occluded: true }, "OCCLUDED"], [{ selected: false, theme: "cleared", occluded: true }, "CLEARED"],
    [{ selected: false, theme: "absent" }, "NO_BACKGROUND"],
    [{ cdp: "wrong-host", theme: "cleared", selected: false }, "UNVERIFIED"],
    [{ media: false, unverifiable: true, mediaVisible: false }, "UNVERIFIED"],
    [{ state: "ready", media: null }, "UNVERIFIED"], [{ state: "probe-timeout" }, "UNVERIFIED"],
    [{ state: "plugin-wired", guardian: "not-applicable" }, "UNVERIFIED"],
  ]) assert.equal(classifyDoctor({ ...visible, ...patch }), code, JSON.stringify(patch));
});

test("a failed probe cannot suppress other hosts or leak arbitrary diagnostic content", async () => {
  const secret = "Cookie=private-token C:/Users/Someone/My Movie.mp4";
  const doctor = createDoctor({
    hosts: ["codex", "workbuddy"], defaultOptions: () => ({ platform: "win32", home: os.tmpdir(), env: {} }),
    detectHostAvailability: () => ({ available: true }),
    getHostStatus: () => ({ installed: true, runtimeReady: true, missingRuntime: [] }),
    runHostHealth: async host => {
      if (host === "codex") throw new Error(secret);
      return { ...visible, state: secret, opaqueSelectors: [secret], reason: secret, entry: secret, client: secret };
    },
  });
  const report = await doctor();
  assert.deepEqual(report.hosts.map(r => r.evidence.state), ["probe-failed", "unknown"]);
  assert.equal(report.hosts[1].evidence.opaqueSelectorCount, 1);
  for (const format of ["json", "text", "markdown"]) {
    const result = formatDoctor(report, format);
    assert.doesNotMatch(result, /Cookie|private-token|Someone|Movie|\x1b/);
    assert.match(result, /workbuddy/);
  }
  assert.equal(doctorExitCode(report), 1);
});

test("WorkBuddy diagnosis tracks runtime drift, clear, file moves and bad config without writing state", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc 私人 空格-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: home, APPDATA: home, XDG_CONFIG_HOME: home };
  const runtimeRoot = path.join(home, "bundle");
  const directory = path.join(home, "beautiCode", "runtime", "workbuddy");
  const version = "v-1734861600123-48192-a1b2c3d4";
  const entrypoint = "scripts/wb-cdp-runner.mjs";
  function write(file, body) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  const pointer = path.join(directory, "current.json");
  write(pointer, JSON.stringify({ schema: "beauticode.runtime/v1", host: "workbuddy", version, entrypoint }));
  const current = path.join(directory, "versions", version);
  for (const name of [entrypoint, "packages/core/dist/media-health.js", "packages/adapter-workbuddy/dist/index.js",
    "packages/adapter-workbuddy/dist/contract.js"]) {
    write(path.join(current, name), "same");
    write(path.join(runtimeRoot, "workbuddy", name), "same");
  }
  const file = path.join(home, "personal image.png");
  const bar = "packages/adapter-workbuddy/dist/background-bar.js";
  write(path.join(current, bar), "export const BACKGROUND_BAR_VERSION = 'v10.8';");
  write(path.join(runtimeRoot, "workbuddy", bar), "export const BACKGROUND_BAR_VERSION = 'v10.8';");
  const state = path.join(home, "beauticode", "state.json");
  write(file, "fixture");
  write(state, JSON.stringify({ wallpaper: file, activeThemeId: "sensitive" }));
  let health = visible;
  const probe = () => runDoctor("workbuddy", {
    home, env, runtimeRoot, platform: process.platform === "win32" ? "win32" : "linux",
    exists: () => true,
    spawnSync: (_, args) => {
      assert.deepEqual(args.slice(1), ["status", "--machine-status"]);
      return { status: 0, stdout: JSON.stringify({ running: true, health }) };
    },
  });
  const first = await probe();
  assert.equal(first.hosts[0].code, "OK");
  assert.equal(first.hosts[0].evidence.runtimeVersion, "v10.8");
  assert.equal(doctorExitCode(first), 0);
  assert.doesNotMatch(JSON.stringify(first), /personal|sensitive|私人|48192|a1b2c3d4/);
  write(path.join(current, entrypoint), "different");
  assert.equal((await probe()).hosts[0].code, "RUNTIME_DIFFERENT");
  write(path.join(current, entrypoint), "same");
  fs.renameSync(file, file + ".moved");
  assert.equal((await probe()).hosts[0].code, "MEDIA_MISSING");
  health = { ...visible, state: "no-background", selected: false, media: false, mediaVisible: false };
  write(state, JSON.stringify({ cleared: true, wallpaper: file }));
  assert.equal((await probe()).hosts[0].code, "CLEARED");
  write(state, "{");
  assert.equal((await probe()).hosts[0].code, "CONFIG_INVALID");
  assert.equal(fs.readFileSync(state, "utf8"), "{");
  write(state, "{}");
  write(pointer, JSON.stringify({ version: "../private" }));
  assert.equal((await probe()).hosts[0].code, "CONFIG_INVALID");
});

test("unsupported and unconfigured clients do not spawn setup or install commands", async () => {
  let calls = 0;
  const options = { platform: "linux", home: "/empty", env: {}, exists: () => true,
    spawnSync: () => { calls++; throw new Error("must not spawn"); } };
  const result = await runDoctor("doubaowork", options);
  assert.equal(result.hosts[0].code, "UNSUPPORTED");
  assert.equal(calls, 0);
  const noClient = await runDoctor("cursor", { ...options, exists: file => file.includes("runtime") });
  assert.equal(noClient.hosts[0].code, "NOT_INSTALLED");
  assert.equal(calls, 0);
});

test("core active manifests distinguish local, managed and absent themes without initializing storage", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-active-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: { LOCALAPPDATA: home, XDG_DATA_HOME: home }, platform: process.platform };
  const dir = path.join(home, "beautiCode", "hosts", "codex", "active");
  const inspect = () => inspectDoctorFiles("codex", options).theme;
  assert.equal(inspect(), "absent");
  assert.deepEqual(fs.readdirSync(home), []);
  fs.mkdirSync(dir, { recursive: true });
  const save = background => fs.writeFileSync(path.join(dir, "background.json"),
    JSON.stringify({ schema: "beauticode.background/v1", background }));
  save(null);
  assert.equal(inspect(), "empty");
  save({ type: "video", source: { kind: "local", path: path.join(home, "gone.mp4") } });
  assert.equal(inspect(), "missing");
  save({ type: "image", source: { kind: "managed", file: "../private" } });
  assert.equal(inspect(), "invalid");
  save({ type: "image", image: "fixture.png" });
  fs.writeFileSync(path.join(dir, "fixture.png"), "fixture");
  assert.equal(inspect(), "present");
});

test("Codex installation and Doctor follow the installer when DSH overrides its root", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-roots-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: home, BEAUTICODE_DATA_ROOT: path.join(home, "dsh-data") };
  const options = { platform: "win32", home, env };
  const plugin = path.join(home, "beautiCode", "codex-plugin");
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "codex-watchdog.mjs"), "// fixture");
  fs.writeFileSync(path.join(plugin, "current.json"), "{");
  assert.equal(getHostStatus("codex", options).installed, true);
  assert.equal(inspectDoctorFiles("codex", options).runtime, "invalid");
  assert.equal(fs.existsSync(env.BEAUTICODE_DATA_ROOT), false);
});

test("media metadata checks reject redirected parents, timeouts and descriptor-only evidence", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-check-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "target");
  const link = path.join(home, "alias");
  fs.mkdirSync(dir);
  fs.symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
  const descriptor = path.join(dir, "project.json");
  fs.writeFileSync(descriptor, "{}");
  assert.equal(inspectMedia(descriptor, process.platform), "unknown");
  assert.equal(inspectMedia(path.join(link, "absent.png"), process.platform), "unknown");
  for (const file of ["//remote/share/file", "relative.png", "file:///private", "\\\\server\\share\\image"]) {
    assert.equal(inspectMedia(file, process.platform, () => assert.fail("unexpected probe")), "unknown");
  }
  let called = false;
  assert.equal(inspectMedia(path.join(dir, "private.jpg"), process.platform, (_, args, opts) => {
    called = true;
    assert.doesNotMatch(args.join(" "), /private\.jpg/);
    assert.ok(opts.timeout > 0 && opts.timeout <= 4000);
    return { error: { code: "ETIMEDOUT" } };
  }), "unknown");
  assert.equal(called, true);
});

test("Linux theme roots follow the Codex store and the DSH bridge separately", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-xdg-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { XDG_DATA_HOME: path.join(home, "data") };
  for (const [host, base] of [["codex", path.join(env.XDG_DATA_HOME, "beautiCode")], ["dsh", path.join(home, ".beauticode")]]) {
    const dir = path.join(base, "hosts", host, "active");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "background.json"), JSON.stringify({ schema: "beauticode.background/v1", background: null }));
    const vars = host === "codex" ? { ...env, LOCALAPPDATA: path.join(home, "launcher") } : env;
    assert.equal(inspectDoctorFiles(host, { platform: "linux", home, env: vars }).theme, "empty");
  }
  const fallbackDir = path.join(home, ".local", "share", "beautiCode", "hosts", "codex", "active");
  fs.mkdirSync(fallbackDir, { recursive: true });
  fs.writeFileSync(path.join(fallbackDir, "background.json"), JSON.stringify({ schema: "beauticode.background/v1", background: null }));
  assert.equal(inspectDoctorFiles("codex", { platform: "linux", home, env: { XDG_DATA_HOME: "" } }).theme, "empty");
  assert.equal(inspectDoctorFiles("codex", { platform: "linux", home, env: { XDG_DATA_HOME: "relative/path" } }).theme, "empty");
});

test("active video manifests verify managed poster presence, size and basename safety", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-video-active-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { home, env: { LOCALAPPDATA: home, XDG_DATA_HOME: home }, platform: process.platform };
  const dir = path.join(home, "beautiCode", "hosts", "codex", "active");
  fs.mkdirSync(dir, { recursive: true });
  const video = path.join(dir, "video.mp4");
  const poster = path.join(dir, "poster.png");
  fs.writeFileSync(video, "video-bytes");
  const save = background => fs.writeFileSync(path.join(dir, "background.json"),
    JSON.stringify({ schema: "beauticode.background/v1", background }));
  const inspect = () => inspectDoctorFiles("codex", options).theme;

  save({ type: "video", video: "video.mp4", image: "../outside.png" });
  assert.equal(inspect(), "invalid");
  save({ type: "video", video: "video.mp4", image: "poster.png" });
  assert.equal(inspect(), "missing");
  fs.writeFileSync(poster, "");
  assert.equal(inspect(), "invalid-media");
  fs.writeFileSync(poster, "poster-bytes");
  assert.equal(inspect(), "present");

  const localVideo = path.join(home, "local.mp4");
  fs.writeFileSync(localVideo, "local-video");
  fs.unlinkSync(poster);
  save({ type: "video", image: "poster.png", source: { kind: "local", path: localVideo } });
  assert.equal(inspect(), "missing");
  fs.writeFileSync(poster, "poster-bytes");
  assert.equal(inspect(), "present");
});

test("media metadata checks reject trailing-slash directories cleanly", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-dir-check-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(inspectMedia(home + path.sep, process.platform), "invalid-media");
});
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
  const res = inspectCursorCdpRestriction({ env: { LOCALAPPDATA: local }, home: root, platform: "win32" });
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
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: local281 }, home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "2.8.1" },
  );

  // 2. All semver prereleases (-dev.1, -rc.1, -preview.2) preserve full version string and stay NOT CLIENT_CDP_DISABLED.
  for (const preVer of ["3.2.0-dev.1", "3.2.1-rc.1", "3.2.1-preview.2"]) {
    const localPre = path.join(root, `l-${preVer}`);
    pin(localPre, makeInstall(path.join(root, `cursor-${preVer}`), { version: preVer }));
    assert.deepEqual(
      inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localPre }, home: root, platform: "win32" }),
      { cdpBlockedByClient: false, clientVersion: preVer },
      preVer,
    );
  }
  const localDevProd = path.join(root, "l-dev-prod");
  pin(localDevProd, makeInstall(path.join(root, "cursor-dev-prod"), { version: "3.2.0", product: { quality: "preview" } }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localDevProd }, home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "3.2.0" },
  );

  // 3. Unknown version -> NOT CLIENT_CDP_DISABLED (keep read-only probe).
  const localUnknown = path.join(root, "l-unknown");
  pin(localUnknown, makeInstall(path.join(root, "cursor-unknown"), {}));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localUnknown }, home: root, platform: "win32" }),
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
    defaultOptions: () => ({ platform: "win32", home: root, env: { LOCALAPPDATA: local336 } }),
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
    defaultOptions: () => ({ platform: "win32", home: root, env: { LOCALAPPDATA: local336 } }),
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
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localRcBuild }, home: root, platform: "win32" }),
    { cdpBlockedByClient: false, clientVersion: "3.2.1-rc.1+build.5" },
  );

  const localFinalBuild = path.join(root, "l-final-build");
  pin(localFinalBuild, makeInstall(path.join(root, "cursor-final-build"), {
    version: "3.2.1+build.5",
    product: { version: "3.2.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localFinalBuild }, home: root, platform: "win32" }),
    { cdpBlockedByClient: true, clientVersion: "3.2.1+build.5" },
  );

  const localUnparseable = path.join(root, "l-unparseable");
  pin(localUnparseable, makeInstall(path.join(root, "cursor-unparseable"), {
    version: "nightly 2026-12-25",
    product: { version: "3.2.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localUnparseable }, home: root, platform: "win32" }),
    { cdpBlockedByClient: false },
  );

  const localConflicting = path.join(root, "l-conflicting");
  pin(localConflicting, makeInstall(path.join(root, "cursor-conflicting"), {
    version: "3.2.1",
    product: { version: "3.2.1-rc.1" },
  }));
  assert.deepEqual(
    inspectCursorCdpRestriction({ env: { LOCALAPPDATA: localConflicting }, home: root, platform: "win32" }),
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
    const result = inspectCursorCdpRestriction({ env: { LOCALAPPDATA: local }, home: root, platform: "win32" });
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
