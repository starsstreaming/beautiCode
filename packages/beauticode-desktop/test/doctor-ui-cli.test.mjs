import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HOSTS } from "../src/index.mjs";

const cli = fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url));
const DROP_ENV = /^(path|appdata|localappdata|userprofile|home|xdg_config_home|xdg_data_home|dsh_home|beauticode_data_root|beauticode_cursor_executable|node_path)$/i;
const isolatedEnv = home => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !DROP_ENV.test(k))),
  PATH: "", NODE_PATH: "", APPDATA: home, LOCALAPPDATA: home, USERPROFILE: home,
  HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, DSH_HOME: home, BEAUTICODE_DATA_ROOT: home,
});
const httpFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });

function runCli(args, { cwd, env }) {
  const res = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 });
  if (res.error) throw res.error;
  return res;
}

async function fetchJson(url, secret) {
  const res = await httpFetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /application\/json/);
  const text = await res.text();
  assert.doesNotMatch(text, secret);
  return JSON.parse(text);
}

async function stopChild(child) {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      let t1, t2;
      const finish = () => { clearTimeout(t1); clearTimeout(t2); child.off("exit", finish).off("error", finish); resolve(); };
      child.once("exit", finish).once("error", finish);
      try { child.kill("SIGTERM"); } catch { return finish(); }
      t1 = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2_000).unref();
      t2 = setTimeout(finish, 5_000).unref();
    });
  }
  child?.stdout?.destroy(); child?.stderr?.destroy();
}

async function startDoctorUi(args, { cwd, env }, children) {
  const child = spawn(process.execPath, [cli, "doctor", "--ui", ...args], { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  for (const s of [child, child.stdout, child.stderr]) s.on("error", () => {});
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  let stdout = "", stderr = "";
  try {
    const url = await new Promise((resolve, reject) => {
      let settled = false, timer;
      const done = (fn, val) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        child.stdout.off("data", onOut); child.stderr.off("data", onErr);
        child.off("error", onErrEvt).off("close", onClose);
        fn(val);
      };
      const onOut = c => { stdout += c; const m = stdout.match(/(http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/doctor\.html)\r?\n/); if (m) { done(resolve, m[1]); child.stdout.resume(); child.stderr.resume(); } };
      const onErr = c => { stderr += c; };
      const onErrEvt = err => done(reject, err);
      const onClose = (c, s) => done(reject, new Error(`doctor --ui exited (${c}/${s})\n${stderr || stdout}`));
      timer = setTimeout(() => done(reject, new Error(`doctor --ui timed out\n${stderr || stdout}`)), 15_000).unref();
      child.stdout.on("data", onOut); child.stderr.on("data", onErr);
      child.once("error", onErrEvt).once("close", onClose);
    });
    return { child, url, stdout };
  } catch (err) { await stopChild(child); throw err; }
}

test("CLI help distinguishes doctor --host from doctor --ui --host", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-help-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const opts = { cwd: temp, env: isolatedEnv(temp) };
  const main = runCli(["--help"], opts);
  assert.equal(main.status, 0);
  assert.match(main.stdout, /\bdoctor\b[^\n]*--host\b[^\n]*--json\b[^\n]*单个宿主/);
  assert.match(main.stdout, /\bdoctor --ui\b[^\n]*--host\b[^\n]*--root\b[^\n]*全部六宿主[^\n]*主题库/);
  const uiHelp = runCli(["doctor", "--ui", "--help"], opts);
  const uiShort = runCli(["doctor", "--ui", "-h"], opts);
  const uiWithHostHelp = runCli(["doctor", "--ui", "--host", "cursor", "--help"], opts);
  assert.equal(uiHelp.status, 0); assert.equal(uiShort.status, 0); assert.equal(uiWithHostHelp.status, 0);
  assert.equal(uiShort.stdout, uiHelp.stdout);
  assert.equal(uiWithHostHelp.stdout, uiHelp.stdout);
  assert.match(uiHelp.stdout, /\bdoctor --ui\b[^\n]*--host\b[^\n]*--root\b/);
  assert.match(uiHelp.stdout, /全部六宿主[\s\S]*--host[^\n]*主题库[\s\S]*单个宿主[\s\S]*\bdoctor --host\b/);
  const themes = runCli(["themes", "--help"], opts);
  assert.equal(themes.status, 0);
  assert.match(themes.stdout, /\bdoctor --ui\b[^\n]*全部六宿主[^\n]*主题库/);
});

test("ordinary doctor --host filters one host while doctor --ui --host diagnoses all six", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-doc-cli-"));
  const home = path.join(temp, "home"), emptyRoot = path.join(temp, "isolated-secret-root"), children = [];
  const secret = /bc-doc-cli-|isolated-secret-root/;
  t.after(async () => { await Promise.allSettled(children.map(stopChild)); await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  await Promise.all([fs.mkdir(home, { recursive: true }), fs.mkdir(emptyRoot, { recursive: true })]);
  const opts = { cwd: temp, env: isolatedEnv(home) };

  const filtered = runCli(["doctor", "--host", "cursor", "--json"], opts);
  assert.equal(filtered.status, 1); assert.doesNotMatch(filtered.stdout, secret);
  const filteredReport = JSON.parse(filtered.stdout);
  assert.equal(filteredReport.schema, "beauticode.doctor/v1");
  assert.deepEqual(filteredReport.hosts.map(r => r.host), ["cursor"]);

  const ui = await startDoctorUi(["--host", "cursor", "--root", emptyRoot], opts, children);
  assert.doesNotMatch(ui.stdout, secret);
  const pageRes = await httpFetch(ui.url);
  assert.equal(pageRes.status, 200); assert.match(pageRes.headers.get("content-type") || "", /text\/html/);
  assert.match(await pageRes.text(), /doctor\.js/);
  const diag = await fetchJson(new URL("./diagnosis", ui.url), secret);
  assert.equal(diag.schema, "beauticode.doctor/v1"); assert.deepEqual(diag.hosts.map(r => r.host), [...HOSTS]);
  const lib = await fetchJson(new URL("./library", ui.url), secret);
  assert.equal(lib.host, "cursor"); assert.deepEqual(lib.themes, []);
  const writeRes = await httpFetch(new URL("./change", ui.url), { method: "POST", headers: { "Content-Type": "application/json", origin: new URL(ui.url).origin }, body: JSON.stringify({ revision: lib.revision, action: "edit", ids: [], patch: {} }) });
  assert.equal(writeRes.status, 405); await writeRes.text();
  const blockedRes = await httpFetch(new URL("./index.html", ui.url));
  assert.equal(blockedRes.status, 403); await blockedRes.text();
  await stopChild(ui.child);

  const def = await startDoctorUi(["--root", emptyRoot], opts, children);
  assert.doesNotMatch(def.stdout, secret);
  assert.equal((await fetchJson(new URL("./library", def.url), secret)).host, "codex");
  assert.deepEqual((await fetchJson(new URL("./diagnosis", def.url), secret)).hosts.map(r => r.host), [...HOSTS]);
  assert.deepEqual(await fs.readdir(emptyRoot), []);
});
