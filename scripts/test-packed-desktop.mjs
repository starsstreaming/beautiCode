import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { verifyArtifactManifest } from "./artifact-manifest.mjs";
import { stageDesktopAggregate } from "./pack-desktop-aggregate.mjs";
import { readPackResult } from "./npm-pack-result.mjs";

test("native npm archive installs offline and runs without workspace modules", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc offline-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const linux = process.platform === "linux";
  const name = linux ? "beauticode-linux" : "beauticode-desktop";
  const stage = path.join(root, "stage");
  await stageDesktopAggregate(stage, { variant: linux ? "linux" : "desktop", build: false });
  const npm = process.env.npm_execpath || (linux ? null : path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"));
  const runNpm = args => execFileSync(npm ? process.execPath : "npm", [...(npm ? [npm] : []), ...args,
    "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 90_000,
  });
  const artifact = readPackResult(runNpm(["pack", stage, "--json"]), name);
  const prefix = path.join(root, "isolated");
  runNpm(["install", "--prefix", prefix, path.join(root, artifact.filename)]);
  const installed = path.join(prefix, "node_modules", name);
  const receipt = await verifyArtifactManifest(installed);
  assert.equal(receipt.packageName, name);
  assert.equal(receipt.packageVersion, artifact.version);
  const bin = path.join(installed, "bin", name + ".mjs");
  await fs.access(path.join(prefix, "node_modules/.bin", name + (linux ? "" : ".cmd")));
  const home = path.join(root, "empty");
  // Windows creates these profile directories during read-only registry queries.
  await fs.mkdir(path.join(home, "AppData", "Roaming"), { recursive: true });
  await fs.mkdir(path.join(home, "Microsoft", "Windows", "Caches"), { recursive: true });
  const before = await fs.readdir(home, { recursive: true });
  const env = { ...process.env, APPDATA: home, LOCALAPPDATA: home, USERPROFILE: home, HOME: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, DSH_HOME: home, BEAUTICODE_DATA_ROOT: home, NODE_PATH: "" };
  function cli(...args) {
    try {
      return { status: 0, text: execFileSync(process.execPath, [bin, ...args],
        { cwd: prefix, env, encoding: "utf8", windowsHide: true, timeout: 60_000 }) };
    } catch (error) {
      if (error.status !== 1 || args[0] !== "doctor") throw error;
      return { status: error.status, text: error.stdout };
    }
  }
  const hosts = ["dsh", "codex", "workbuddy", "cursor", "doubao", "doubaowork"];
  assert.match(cli("--help").text, /doctor/);
  if (!linux) {
    assert.match(cli("themes", "--help").text, /relink/);
    const empty = path.join(root, "empty-store");
    assert.deepEqual(JSON.parse(cli("themes", "list", "--root", empty).text).themes, []);
    await assert.rejects(fs.stat(empty), { code: "ENOENT" });
    for (const asset of [
      "index.html", "manager.css", "manager.js", "manager-detail.js", "manager-format.js",
      "manager-list.js", "manager-preview.js", "doctor.html", "doctor.css", "doctor.js", "relink.js",
    ]) {
      await fs.access(path.join(installed, "src", "manager", asset));
    }
    for (const module of ["theme-cli", "theme-server", "theme-archive", "theme-config", "theme-recovery"]) {
      await import(pathToFileURL(path.join(installed, "src", module + ".mjs")));
    }
  }
  for (const host of hosts) {
    const result = JSON.parse(cli(host, "status").text);
    assert.equal(result.host, host);
    assert.equal(result.runtimeReady, true, host);
    assert.equal(result.installed, false);
    const entry = host === "dsh" ? "dsh/index.mjs" : host === "codex" ? "codex/cli.js"
      : (host === "workbuddy" ? "workbuddy" : "desktop") + "/packages/adapter-" + host + "/dist/index.js";
    await import(pathToFileURL(path.join(installed, "runtime", entry)).href);
  }
  const doctor = cli("doctor", "--json");
  assert.equal(doctor.status, 1);
  const report = JSON.parse(doctor.text);
  assert.equal(report.version, artifact.version);
  assert.deepEqual(report.hosts.map(row => row.host), hosts);
  for (const row of report.hosts) {
    if (linux && ["doubao", "doubaowork"].includes(row.host)) assert.equal(row.code, "UNSUPPORTED");
    else if (row.host === "cursor" && row.code === "CLIENT_CDP_DISABLED") {
      // An empty user profile does not hide a system-wide release installation.
      assert.equal(row.evidence.detected, true);
      assert.equal(row.evidence.configured, false);
      assert.equal(row.evidence.cdpBlockedByClient, true);
      assert.match(row.evidence.clientVersion, /^(?:[3-9]|[1-9]\d+)\.\d+\.\d+(?:\+[\w.-]+)?$/);
      assert.equal(row.actionRequired, false);
    }
    else assert.ok(["NOT_CONFIGURED", "NOT_INSTALLED"].includes(row.code), row.host + " " + row.code);
  }
  const md = cli("doctor", "--host", "doubaowork", "--markdown");
  assert.equal(md.status, 1);
  assert.match(md.text, /^## doubaowork \[(?:UNSUPPORTED|NOT_CONFIGURED|NOT_INSTALLED)\]/m);
  assert.deepEqual(await fs.readdir(home, { recursive: true }), before);
  if (!linux) {
    const web = path.join(home, "profiles", "web");
    const patch = path.join(web, "cordis.patch.yml");
    const pointer = path.join(home, "beautiCode", "control-center", "package.json");
    await fs.mkdir(web, { recursive: true });
    await fs.writeFile(path.join(web, "package.json"), '{"private":true,"dependencies":{}}\n');
    await fs.writeFile(patch, "# User note\n- insert:\n    - id: another-plugin\n");
    cli("dsh", "install");
    const embedded = await verifyArtifactManifest(path.join(installed, "runtime", "dsh"));
    const active = await verifyArtifactManifest(path.join(home, "plugins", "beauticode-dsh"));
    assert.equal(active.packageVersion, embedded.packageVersion);
    assert.equal(active.sourceCommit, receipt.sourceCommit);
    assert.equal(JSON.parse(await fs.readFile(pointer, "utf8")).packageRoot, installed);
    assert.equal(JSON.parse(cli("dsh", "status").text).installed, true);
    cli("dsh", "uninstall");
    cli("dsh", "uninstall");
    assert.equal(JSON.parse(cli("dsh", "status").text).installed, false);
    assert.match(await fs.readFile(patch, "utf8"), /# User note/);
    assert.match(await fs.readFile(patch, "utf8"), /id: another-plugin/);
    await assert.rejects(fs.lstat(pointer), { code: "ENOENT" });
  }
  t.diagnostic(artifact.filename + " " + artifact.integrity);
});
