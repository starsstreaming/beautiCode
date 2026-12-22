#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { officialSha256, rollback, sha256 } from "./rollback.mjs";

const { values } = parseArgs({ options: {
  official: { type: "string" }, candidate: { type: "string" }, baseline: { type: "boolean" },
} });
assert(values.official && values.candidate, "Supply --official FILE --candidate FILE [--baseline]");
assert.equal(sha256(values.official), officialSha256, "Wrong official archive");
assert(process.env.TEMP && path.isAbsolute(process.env.TEMP), "Set TEMP to an isolated local directory");
const work = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP), "beauticode-drill-"));
const at = (...parts) => path.join(work, ...parts);
const log = event => console.log(JSON.stringify(event));
const env = {
  SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: work, TMP: work, TMPDIR: work,
  HOME: work, USERPROFILE: work, LOCALAPPDATA: at("local"), APPDATA: at("roaming"),
  XDG_DATA_HOME: at("data"), XDG_CONFIG_HOME: at("config"), CODEX_HOME: at("codex"),
};
const child = { cwd: work, windowsHide: true, encoding: "utf8", timeout: 60000, env };
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const root = at("store");
const backup = at("backup");
const recovered = at("recovered");
for (const key of ["official", "candidate"]) {
  fs.copyFileSync(values[key], at(key + ".tgz"), fs.constants.COPYFILE_EXCL);
}
assert.equal(sha256(at("official.tgz")), officialSha256);
log({ work, officialSha256, candidateSha256: sha256(at("candidate.tgz")), baseline: !!values.baseline });

// Encode real media locally. Decode a frame before handing the files to either store.
async function fixtures() {
  const module = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
  assert(module, "Set BEAUTICODE_PLAYWRIGHT_MODULE to the Playwright entry point");
  const entry = path.isAbsolute(module) && fs.statSync(module).isDirectory()
    ? path.join(module, "index.mjs") : module;
  const { chromium } = await import(path.isAbsolute(entry) ? pathToFileURL(entry) : entry);
  const browser = await chromium.launch({
    headless: true, channel: process.env.BEAUTICODE_BROWSER_CHANNEL || "msedge",
    args: ["--disable-background-networking"],
  });
  try {
    const page = await browser.newPage({ offline: true });
    const result = await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 96;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#134669";
      ctx.fillRect(0, 0, 160, 96);
      const image = canvas.toDataURL();
      const recorder = new MediaRecorder(canvas.captureStream(12), { mimeType: "video/mp4" });
      const chunks = [];
      const done = new Promise((resolve, reject) => {
        recorder.ondataavailable = e => chunks.push(e.data);
        recorder.onerror = () => reject(new Error("MP4 recording failed"));
        recorder.onstop = resolve;
      });
      recorder.start();
      ctx.fillStyle = "#ffd384";
      for (let i = 0; i < 16; i++) {
        ctx.fillRect(i * 10, 24, 8, 48);
        await new Promise(resolve => setTimeout(resolve, 90));
      }
      recorder.stop();
      await done;
      const blob = new Blob(chunks, { type: "video/mp4" });
      const video = document.createElement("video");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No decoded frame")), 10000);
        video.onloadeddata = () => { clearTimeout(timer); resolve(); };
        video.onerror = () => reject(new Error("MP4 decoding failed"));
        video.src = URL.createObjectURL(blob);
      });
      return { image, poster: canvas.toDataURL("image/jpeg"), bytes: [...new Uint8Array(await blob.arrayBuffer())],
        width: video.videoWidth, height: video.videoHeight, duration: video.duration };
    });
    assert(result.width === 160 && result.height === 96 && result.duration > 0.75);
    log({ decoded: [result.width, result.height], duration: result.duration });
    fs.writeFileSync(at("image.png"), Buffer.from(result.image.split(",")[1], "base64"));
    fs.writeFileSync(at("poster.jpg"), Buffer.from(result.poster.split(",")[1], "base64"));
    fs.writeFileSync(at("video.mp4"), Buffer.from(result.bytes));
  } finally {
    await browser.close();
  }
}

const prefix = at("prefix");
fs.mkdirSync(prefix);
fs.writeFileSync(path.join(prefix, "package.json"), '{"private":true}');
const npm = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");

async function install(stage, archive, failure = false) {
  execFileSync(process.execPath, [npm, "install", "--prefix", prefix, "--offline", "--ignore-scripts",
    "--no-audit", "--no-fund", "--no-update-notifier", "--cache", at("cache"),
    "--userconfig", at("empty.npmrc"), "--globalconfig", at("global.npmrc"),
    "--save-exact", at(archive + ".tgz")], child);
  // A distinct import path avoids reusing the ESM cache from the previous install.
  const dir = at(stage);
  fs.cpSync(path.join(prefix, "node_modules/beauticode-desktop"), dir, { recursive: true });
  const { version } = readJson(path.join(dir, "package.json"));
  const installed = readJson(path.join(prefix, "package-lock.json")).packages["node_modules/beauticode-desktop"];
  const digest = createHash("sha512").update(fs.readFileSync(at(archive + ".tgz"))).digest("base64");
  assert.equal(installed.integrity, "sha512-" + digest);
  assert.equal(installed.version, version);
  if (archive === "official") assert.equal(version, "1.0.1");
  else assert.notEqual(version, "1.0.1");
  const runtimeRoot = path.join(dir, "runtime");
  const api = await import(pathToFileURL(path.join(dir, "src/index.mjs")));
  const core = await import(pathToFileURL(path.join(runtimeRoot, "desktop/packages/core/dist/index.js")));
  // Both the synchronous and the progress-aware probe are doubles. No setup script runs.
  const calls = [];
  const probe = (exe, [script, ...args]) => {
    assert.equal(exe, process.execPath);
    assert.equal(script, path.join(runtimeRoot, "desktop/scripts/desktop-cdp-setup.mjs"));
    assert.deepEqual(args.slice(0, 2), ["--host", "cursor"]);
    calls.push(args[2]);
    return { status: 0, stdout: JSON.stringify({ running: !failure, cdp: { client: "closed" } }) };
  };
  const options = {
    platform: "win32", home: work, env, runtimeRoot,
    exists: file => file.startsWith(runtimeRoot + path.sep) ? fs.existsSync(file) : file.startsWith(work + path.sep),
    spawnSync: probe,
    execFile: (exe, args, opts, callback) => callback(null, probe(exe, args).stdout),
  };
  assert.equal(api.getHostStatus("cursor", options).runtimeReady, true);
  api.runHostCommand("cursor", "install", options);
  const health = await api.runHostHealth("cursor", options);
  assert.deepEqual(calls, ["install", "status"]);
  assert.equal(health.state, failure ? "guardian-not-ready" : "waiting-for-launch");
  log({ stage, version, simulatedGuardian: health.state });
  return { store: location => new core.BackgroundStore({ root: location }), dir };
}

const effects = { preset: "internal", rain: true, overlay: true, water: true };
const settings = { volume: 0.4, muted: true, fit: "cover" };
await fixtures();
const first = await install("initial", "official");
const original = first.store(root);
await original.commitImport({ type: "image", imagePath: at("image.png"), effects });
const image = await original.saveCurrentTheme("山景");
await original.commitImport({ type: "video", videoPath: at("video.mp4"), imagePath: at("poster.jpg") });
const movie = await original.saveCurrentTheme("海浪", { videoPositionSec: 0.25 });
fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify(settings), { flag: "wx" });

async function check(store, position, name, prefs = settings) {
  const list = await store.listSavedThemes();
  assert.equal(list.find(item => item.id === image.id)?.name, image.name);
  assert.equal(list.find(item => item.id === movie.id)?.name, name);
  const picture = await store.loadSavedTheme(image.id);
  assert.deepEqual(picture.input.effects, effects);
  assert.equal(sha256(picture.input.imagePath), sha256(at("image.png")));
  const video = await store.loadSavedTheme(movie.id);
  assert.equal(video.videoPositionSec, position);
  assert.equal(video.input.startAt, position);
  assert.equal(await store.getSavedThemeVideoPosition(movie.id), position);
  assert.equal(sha256(video.input.imagePath), sha256(at("poster.jpg")));
  assert.equal(sha256(video.input.videoPath), sha256(at("video.mp4")));
  assert.equal(sha256(await store.activeVideoPath()), sha256(at("video.mp4")));
  assert.equal(sha256(await store.activeImagePath()), sha256(at("poster.jpg")));
  assert.deepEqual(readJson(path.join(store.paths.root, "settings.json")), prefs);
}

await check(original, 0.25, movie.name);
const paths = ["--root", root, "--backup", backup];
rollback(["backup", ...paths], log);
assert(!fs.existsSync(backup));
rollback(["backup", ...paths, "--apply"], log);
const pin = ["--sha256", sha256(path.join(backup, "manifest.json"))];
rollback(["verify", "--backup", backup, ...pin], log);

const upgraded = await install("upgrade", "candidate");
const current = upgraded.store(root);
await check(current, 0.25, movie.name);
const edited = values.baseline ? movie.name : "海浪新版";
if (values.baseline) {
  log({ themesEdit: "not tested on stand-in" });
} else {
  execFileSync(process.execPath, [path.join(upgraded.dir, "bin/beauticode-desktop.mjs"),
    "themes", "edit", "--root", root, "--id", movie.id, "--name", edited, "--confirm"], child);
}
assert((await current.updateSavedThemeVideoPosition(movie.id, 0.5)).ok);
await check(current, 0.5, edited);
const older = await install("downgrade", "official");
await check(older.store(root), 0.5, edited);
assert((await older.store(root).updateSavedThemeVideoPosition(movie.id, 0.625)).ok);
const again = await install("reupgrade", "candidate");
await check(again.store(root), 0.625, edited);

const prior = await install("before-failure", "official");
await check(prior.store(root), 0.625, edited);
const failed = await install("failed-upgrade", "candidate", true);
await check(failed.store(root), 0.625, edited);
const updated = { ...settings, muted: false };
fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify(updated));
fs.writeFileSync(path.join(root, "new-user-file"), "keep", { flag: "wx" });
assert((await failed.store(root).updateSavedThemeVideoPosition(movie.id, 0.75)).ok);
const latest = ["--root", root, "--backup", at("after-failure")];
rollback(["backup", ...latest, "--apply"], log);
const restore = ["restore", ...paths, ...pin];
assert.throws(() => rollback([...restore, "--apply"], log), /Original changed/);
const to = at("rollback-package");
rollback(["package", "--tarball", at("official.tgz"), "--to", to], log);
assert(!fs.existsSync(to));
rollback(["package", "--tarball", at("official.tgz"), "--to", to, "--apply"], log);
const rolledBack = await install("rollback", "official");
await check(rolledBack.store(root), 0.75, edited, updated);
rollback([...restore, "--to", recovered], log);
assert(!fs.existsSync(recovered));
rollback([...restore, "--to", recovered, "--apply"], log);
await check(rolledBack.store(recovered), 0.25, movie.name);
assert(!fs.existsSync(path.join(recovered, "new-user-file")));
assert.equal(fs.readFileSync(path.join(root, "new-user-file"), "utf8"), "keep");
await check(rolledBack.store(root), 0.75, edited, updated);
rollback(["restore", ...latest], log);
rollback(["verify", "--backup", backup, ...pin], log);
const finalUpgrade = await install("after-recovery", "candidate");
await check(finalUpgrade.store(recovered), 0.25, movie.name);
await check(finalUpgrade.store(root), 0.75, edited, updated);
log({ passed: true, originalProgress: 0.75, restoredProgress: 0.25, work });
