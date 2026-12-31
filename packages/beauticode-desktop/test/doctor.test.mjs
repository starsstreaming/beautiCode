import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HOSTS, getHostStatus, parseCommand, runDoctor } from "../src/index.mjs";
import { classifyDoctor, createDoctor, doctorExitCode, formatDoctor } from "../src/doctor.mjs";
import { inspectDoctorFiles } from "../src/doctor-files.mjs";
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
    [{}, "OK"], [{ entry: "visible" }, "OK"], [{ theme: "absent" }, "UNVERIFIED"], [{ supported: false }, "UNSUPPORTED"], [{ detected: false }, "NOT_INSTALLED"],
    [{ configured: false }, "NOT_CONFIGURED"], [{ bundleReady: false }, "RUNTIME_MISSING"],
    [{ runtime: "missing" }, "RUNTIME_MISSING"], [{ runtime: "invalid" }, "CONFIG_INVALID"],
    [{ runtime: "different" }, "RUNTIME_DIFFERENT"], [{ state: "conflict" }, "CONFIG_INVALID"],
    [{ theme: "invalid" }, "CONFIG_INVALID"], [{ theme: "missing" }, "MEDIA_MISSING"],
    [{ theme: "invalid-media" }, "MEDIA_FAILED"], [{ state: "media-not-ready" }, "MEDIA_FAILED"],
    [{ client: "closed" }, "NOT_RUNNING"], [{ guardian: "not-running" }, "GUARDIAN_FAILED"],
    [{ state: "host-ui-updated" }, "UI_CHANGED"], [{ style: false }, "INJECTION_FAILED"], [{ stage: false }, "INJECTION_FAILED"],
    [{ state: "cdp-missing" }, "STARTING"], [{ client: "ambiguous" }, "UNVERIFIED"],
    [{ selected: false }, "RESTORE_FAILED"], [{ selected: false, style: false, stage: false }, "RESTORE_FAILED"],
    [{ mediaVisible: false }, "OCCLUDED"],
    [{ occluded: true }, "OCCLUDED"], [{ selected: false, theme: "cleared", occluded: true }, "CLEARED"],
    [{ selected: false, style: false, stage: false, state: "no-background", theme: "cleared" }, "CLEARED"],
    [{ selected: false, style: false, stage: false, state: "no-background", theme: "empty" }, "NO_BACKGROUND"],
    [{ selected: false, style: true, stage: false, state: "no-background", theme: "absent" }, "NO_BACKGROUND"],
    [{ selected: false, style: false, stage: false, entry: "not-mounted", theme: "cleared" }, "INJECTION_FAILED"],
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

for (const host of ["codex", "workbuddy", "cursor", "doubao", "doubaowork"]) {
  test("Doctor does not claim a package match when only the " + host + " helpers drift", t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-runtime-drift-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { LOCALAPPDATA: home, APPDATA: home };
    const runtimeRoot = path.join(home, "bundle");
    const codex = host === "codex", wb = host === "workbuddy";
    const name = codex ? "codex-plugin" : host;
    const owner = path.join(home, "beautiCode", codex ? "" : "runtime", name);
    const version = "v-1734861600123-48192-a1b2c3d4";
    const current = path.join(owner, "versions", version);
    const bundled = path.join(runtimeRoot, codex || wb ? host : "desktop");
    const write = (file, body) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    };
    const required = codex ? ["codex-watchdog.mjs", "watch-host.mjs", "vendor/adapter-codex/index.js",
      "vendor/adapter-codex/renderer/background-runtime.js"] :
      [wb ? "scripts/wb-cdp-runner.mjs" : "scripts/desktop-cdp-runner.mjs", "packages/core/dist/media-health.js",
        "packages/adapter-" + host + "/dist/index.js",
        ...(wb ? ["packages/adapter-workbuddy/dist/contract.js", "packages/adapter-workbuddy/dist/background-bar.js"]
          : ["packages/adapter-desktop-cdp/dist/runtime.js"])];
    const extra = codex ? ["lifecycle.mjs", "vendor/adapter-codex/renderer/console.js", "vendor/core/file-lock.js", "guardian-handoff.mjs"] :
      ["scripts/quick-launch.mjs", "packages/core/dist/control-center-backend.js", "packages/adapter-" + host + "/dist/other.js"];
    write(path.join(owner, "current.json"), JSON.stringify({
      schema: "beauticode.runtime/v1", host: name, version, entrypoint: required[0],
    }));
    const inspect = () => inspectDoctorFiles(host, { home, env, runtimeRoot, platform: "win32" }).runtime;
    if (host === "cursor") extra.push("packages/beauticode-desktop/src/cursor-bundle.mjs");
    for (const rel of [...required, ...extra]) {
      write(path.join(bundled, rel), "A");
      write(path.join(current, rel), "A");
    }
    write(path.join(bundled, codex ? "cli.js" : "scripts/setup.mjs"), "installer only");
    assert.equal(inspect(), "matched");
    for (const rel of extra) {
      write(path.join(current, rel), "B");
      assert.equal(inspect(), "different", rel);
      write(path.join(current, rel), "A");
    }
    fs.unlinkSync(path.join(current, extra[0]));
    assert.notEqual(inspect(), "matched");
    write(path.join(current, extra[0]), "A");
    const directory = path.dirname(path.join(current, extra[1]));
    const redirect = path.join(home, "unrelated-files");
    fs.renameSync(directory, redirect);
    fs.symlinkSync(redirect, directory, process.platform === "win32" ? "junction" : "dir");
    assert.equal(inspect(), "invalid");
    fs.unlinkSync(directory);
    fs.renameSync(redirect, directory);
    const versions = path.dirname(current);
    fs.renameSync(versions, redirect);
    fs.symlinkSync(redirect, versions, process.platform === "win32" ? "junction" : "dir");
    assert.equal(inspect(), "invalid");
    fs.unlinkSync(versions);
  });
}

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

test("Codex health-to-Doctor pipeline classifies actively cleared background as NO_BACKGROUND, not INJECTION_FAILED", async (t) => {
  const { createHealthRunner } = await import("../src/health.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-codex-clear-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: root, XDG_DATA_HOME: root };
  const runtimeRoot = path.join(root, "bundle");
  const pluginDir = path.join(root, "beautiCode", "codex-plugin");
  const version = "v-1734861600123-48192-a1b2c3d4";
  const current = path.join(pluginDir, "versions", version);
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  write(path.join(pluginDir, "current.json"), JSON.stringify({
    schema: "beauticode.runtime/v1",
    host: "codex-plugin",
    version,
    entrypoint: "codex-watchdog.mjs",
  }));
  for (const rel of [
    "codex-watchdog.mjs",
    "watch-host.mjs",
    "vendor/adapter-codex/index.js",
    "vendor/adapter-codex/renderer/background-runtime.js",
  ]) {
    write(path.join(current, rel), "same");
    write(path.join(runtimeRoot, "codex", rel), "same");
  }
  const activeDir = path.join(root, "beautiCode", "hosts", "codex", "active");
  const saveBg = (background) => write(
    path.join(activeDir, "background.json"),
    JSON.stringify({ schema: "beauticode.background/v1", background }),
  );
  saveBg(null);

  let probePayload = {
    installation: "ready", guardian: "running", host: "running",
    cdp: "connected", entry: "visible", primaryPages: 1, action: "none",
    anchor: true, style: false, stage: false, selected: false,
    media: false, mediaVisible: false, occluded: false, opaqueSelectors: [], unverifiable: false,
  };
  const healthRunner = createHealthRunner({
    hosts: ["codex"],
    defaultOptions: (opts) => ({ platform: process.platform, home: root, env, runtimeRoot, ...opts }),
    getHostStatus: () => ({ installed: true }),
    runCodexHealth: async () => probePayload,
  });
  const doctor = createDoctor({
    hosts: ["codex"],
    defaultOptions: (opts) => ({ platform: process.platform, home: root, env, runtimeRoot, ...opts }),
    detectHostAvailability: () => ({ available: true }),
    getHostStatus: () => ({ installed: true, runtimeReady: true, missingRuntime: [] }),
    runHostHealth: (host, opts) => healthRunner.runHostHealth(host, opts),
  });

  // 1. Cleared background where clearStage() removed both stage and style -> NO_BACKGROUND (exit 0).
  const clearedReport = await doctor("codex");
  assert.equal(clearedReport.hosts[0].evidence.state, "no-background");
  assert.equal(clearedReport.hosts[0].code, "NO_BACKGROUND");
  assert.equal(clearedReport.hosts[0].actionRequired, false);
  assert.equal(doctorExitCode(clearedReport), 0);

  // 2. Saved theme exists on disk while page has selected=false, style=false, stage=false -> RESTORE_FAILED.
  write(path.join(activeDir, "bg.png"), "png-bytes");
  saveBg({ type: "image", image: "bg.png" });
  const restoreFailed = await doctor("codex");
  assert.equal(restoreFailed.hosts[0].code, "RESTORE_FAILED");
  assert.equal(restoreFailed.hosts[0].actionRequired, true);

  // 3. Selected background with missing stage or style -> INJECTION_FAILED.
  probePayload = { ...probePayload, selected: true, style: true, stage: false };
  const partialStage = await doctor("codex");
  assert.equal(partialStage.hosts[0].evidence.state, "partial-injection");
  assert.equal(partialStage.hosts[0].code, "INJECTION_FAILED");
});
