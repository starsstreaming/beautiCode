import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { runHostCommand, getHostStatus } from "../src/index.mjs";
import { preparePointerRemoval, writeControlCenterPackagePointer } from "../src/control-center-pointer.mjs";

const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const dsh = json(new URL("../../../integrations/deepseek-harness/package.json", import.meta.url));

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc host-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { USERPROFILE: home, HOME: home, LOCALAPPDATA: home, APPDATA: home,
    DSH_HOME: path.join(home, ".dsh"), XDG_DATA_HOME: home, XDG_CONFIG_HOME: home };
  const options = { home, platform: "win32", env, spawnSync: () => ({ status: 0 }),
    writeControlCenterPointer: true, removeShortcut: () => true };
  const pointer = path.join(home, "beautiCode", "control-center", "package.json");
  const act = (host, command) => runHostCommand(host, command, options);
  return { home, env, options, pointer, act };
}

test("only the last successful host uninstall removes its own pointer, preserving themes and receipts", t => {
  const { home, options, pointer, act } = fixture(t);
  act("dsh", "install");
  const note = path.join(path.dirname(pointer), "repair.json");
  fs.writeFileSync(note, "keep");
  const startup = path.join(home, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  fs.mkdirSync(startup, { recursive: true });
  const launcher = path.join(startup, "beauticode-wb-runner.vbs");
  fs.writeFileSync(launcher, "owned");
  assert.equal(getHostStatus("workbuddy", options).installed, true);
  act("dsh", "uninstall");
  assert.ok(fs.existsSync(pointer));
  fs.unlinkSync(launcher);
  assert.throws(() => runHostCommand("workbuddy", "uninstall", {
    ...options, spawnSync: () => ({ status: 1 }),
  }), /failed/);
  assert.ok(fs.existsSync(pointer));
  act("workbuddy", "uninstall");
  assert.ok(!fs.existsSync(pointer));
  act("workbuddy", "uninstall");
  assert.equal(fs.readFileSync(note, "utf8"), "keep");
});

test("uninstall keeps an active DSH pointer until DSH itself has been unwired", t => {
  const { home, env, options, pointer, act } = fixture(t);
  const plugin = path.join(env.DSH_HOME, "plugins", "beauticode-dsh");
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "index.mjs"), "");
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify(dsh));
  act("cursor", "install");
  act("cursor", "uninstall");
  assert.ok(fs.existsSync(pointer));
  fs.rmSync(plugin, { recursive: true });
  act("dsh", "uninstall");
  assert.ok(!fs.existsSync(pointer));
  assert.ok(fs.existsSync(home));
});

test("pointer cleanup rejects a foreign package, malformed metadata, and redirected files", t => {
  const { home, pointer, act } = fixture(t);
  act("dsh", "install");
  const receipt = json(pointer);
  for (const change of [{schema:"unknown"}, {srcDir:home}, {cliPath:home}, {packageRoot:home}, null]) {
    const bytes = change ? JSON.stringify({ ...receipt, ...change }) : "{";
    fs.writeFileSync(pointer, bytes);
    act("dsh", "uninstall");
    assert.equal(fs.readFileSync(pointer, "utf8"), bytes);
  }
  fs.unlinkSync(pointer);
  const other = path.join(home, "other");
  fs.mkdirSync(other);
  const target = path.join(other, "package.json");
  fs.writeFileSync(target, JSON.stringify(receipt));
  fs.rmdirSync(path.dirname(pointer));
  fs.symlinkSync(other, path.dirname(pointer), process.platform === "win32" ? "junction" : "dir");
  act("dsh", "uninstall");
  assert.deepEqual(json(target), receipt);
  fs.unlinkSync(path.dirname(pointer));
});

test("a standalone last DSH uninstall removes the pointer and the empty private directory", t => {
  const { pointer, options, act } = fixture(t);
  assert.equal(writeControlCenterPackagePointer(options), pointer);
  act("dsh", "uninstall");
  assert.equal(fs.existsSync(pointer), false);
  assert.equal(fs.existsSync(path.dirname(pointer)), false);
});

test("an older installer leaves newer pointer schemas and their owners intact", t => {
  const { pointer, options, act } = fixture(t);
  act("dsh", "install");
  const original = json(pointer);
  for (const schema of ["beauticode.control-center-package/v2", null, 2]) {
    const bytes = JSON.stringify({ ...original, schema });
    fs.writeFileSync(pointer, bytes);
    assert.equal(writeControlCenterPackagePointer({ ...options, host: "cursor" }), null);
    assert.equal(fs.readFileSync(pointer, "utf8"), bytes);
  }
});

test("Windows path spelling changes still identify the same installed package", {
  skip: process.platform !== "win32",
}, t => {
  const { pointer, options } = fixture(t);
  const srcDir = path.resolve(import.meta.dirname, "../SRC");
  if (!fs.existsSync(srcDir)) return t.skip("case-sensitive package directory");
  assert.equal(writeControlCenterPackagePointer({ ...options, srcDir }), pointer);
  const retire = preparePointerRemoval({ ...options, host: "cursor" });
  assert.equal(typeof retire, "function");
  assert.equal(retire({ dshStillUsed: false, stillUsed: false }), true);
  assert.ok(!fs.existsSync(pointer));
});

test("an old pointer from the same installation is cleaned up without accepting foreign ownership", t => {
  const { pointer, act } = fixture(t);
  act("dsh", "install");
  const { cliPath, srcDir, updatedAt } = json(pointer);
  fs.writeFileSync(pointer, JSON.stringify({ cliPath, srcDir, updatedAt, nodePath: process.execPath }));
  act("dsh", "uninstall");
  assert.ok(!fs.existsSync(pointer));
});

test("a custom DSH home still using the pointer survives an uninstall under the default home", t => {
  const { home, options, pointer, act } = fixture(t);
  const dshHome = path.join(home, "separate-dsh");
  const folder = path.join(dshHome, "plugins", "beauticode-dsh");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "index.mjs"), "");
  const other = { ...options, env: { ...options.env, DSH_HOME: dshHome } };
  runHostCommand("dsh", "install", other);
  act("cursor", "install");
  act("cursor", "uninstall");
  assert.ok(fs.existsSync(pointer));
  fs.unlinkSync(path.join(folder, "index.mjs"));
  runHostCommand("dsh", "uninstall", other);
  assert.ok(!fs.existsSync(pointer));
});

test("uninstall under a custom DSH home respects a default installation from an older CLI", t => {
  const { home, env, pointer, act, options } = fixture(t);
  const plugin = path.join(env.DSH_HOME, "plugins", "beauticode-dsh");
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "index.mjs"), "");
  assert.equal(writeControlCenterPackagePointer(options), pointer);
  const custom = { ...options, env: { ...env, DSH_HOME: path.join(home, "elsewhere") } };
  runHostCommand("dsh", "uninstall", custom);
  assert.ok(fs.existsSync(pointer));
  fs.unlinkSync(path.join(plugin, "index.mjs"));
  act("dsh", "uninstall");
  assert.ok(!fs.existsSync(pointer));
});

test("a replacement installed while uninstall is running is not removed", t => {
  const { pointer, act, options } = fixture(t);
  act("dsh", "install");
  const newer = { ...json(pointer), updatedAt: "2030-01-01T00:00:00.000Z" };
  runHostCommand("dsh", "uninstall", {
    ...options, spawnSync() {
      fs.writeFileSync(pointer, JSON.stringify(newer));
      return { status: 0 };
    },
  });
  assert.deepEqual(json(pointer), newer);
});

test("a failed or incomplete DSH uninstall cannot drop another profile's registration", t => {
  const { home, pointer, act, options } = fixture(t);
  const alternate = path.join(home, "second-profile");
  const more = { ...options, env: { ...options.env, DSH_HOME: alternate } };
  const file = path.join(alternate, "plugins", "beauticode-dsh", "index.mjs");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "still configured");
  act("dsh", "install");
  runHostCommand("dsh", "install", more);
  const prior = fs.readFileSync(pointer, "utf8");
  assert.equal(prior.includes("second-profile"), false);
  assert.throws(() => runHostCommand("dsh", "uninstall", { ...more, spawnSync: () => ({status: 1}) }), /failed/);
  assert.equal(fs.readFileSync(pointer, "utf8"), prior);
  // A successful return alone is insufficient while the plugin still exists.
  runHostCommand("dsh", "uninstall", more);
  act("dsh", "uninstall");
  assert.ok(fs.existsSync(pointer));
  fs.unlinkSync(file);
  runHostCommand("dsh", "uninstall", more);
  assert.ok(!fs.existsSync(pointer));
});

test("cleanup preserves records with damaged ownership or unexpected shared links", t => {
  const { home, pointer, act } = fixture(t);
  act("dsh", "install");
  const initial = json(pointer);
  for (const dshOwners of [null, {}, "invalid", [false], ["z".repeat(64)], [null, ...initial.dshOwners]]) {
    const raw = JSON.stringify({ ...initial, dshOwners });
    fs.writeFileSync(pointer, raw);
    act("dsh", "uninstall");
    assert.ok(fs.existsSync(pointer), JSON.stringify(dshOwners));
    assert.equal(fs.readFileSync(pointer, "utf8"), raw);
  }
  fs.writeFileSync(pointer, JSON.stringify(initial));
  const linked = path.join(home, "same-inode");
  fs.linkSync(pointer, linked);
  act("dsh", "uninstall");
  assert.ok(fs.existsSync(pointer));
  assert.deepEqual(json(linked), initial);
});

test("cleanup preserves records with missing timestamps or an invalid schema", t => {
  const { pointer, act } = fixture(t);
  act("dsh", "install");
  const original = json(pointer);
  for (const change of [{ updatedAt: null }, { updatedAt: "not-a-date" }, { dshOwners: [], schema: null }]) {
    const record = { ...original, ...change };
    fs.writeFileSync(pointer, JSON.stringify(record));
    act("dsh", "uninstall");
    assert.deepEqual(json(pointer), record);
  }
});

test("overlapping installs retain each DSH owner without storing profile paths", async t => {
  const { home, env, pointer, options } = fixture(t);
  const barrier = new SharedArrayBuffer(8);
  const slots = new Int32Array(barrier);
  const profiles = Array.from({ length: 5 }, (_, i) => path.join(home, "alternate-" + i));
  const url = new URL("../src/control-center-pointer.mjs", import.meta.url).href;
  const workers = profiles.map(DSH_HOME => new Worker(`
    const {workerData, parentPort} = require("node:worker_threads");
    import(workerData.url).then(({ writeControlCenterPackagePointer }) => {
      const slots = new Int32Array(workerData.barrier);
      Atomics.add(slots, 0, 1);
      parentPort.postMessage("ready");
      Atomics.wait(slots, 1, 0, 5000);
      if (!writeControlCenterPackagePointer(workerData.options)) throw Error("pointer was not written");
    });
  `, { eval: true, workerData: { barrier, url, options: { platform: "win32", home, host: "dsh", env: { ...env, DSH_HOME } } } }));
  const done = workers.map(worker => new Promise((resolve, reject) => {
    worker.on("error", reject);
    worker.on("exit", code => code ? reject(Error("worker exited " + code)) : resolve());
    worker.on("message", () => {
      if (Atomics.load(slots, 0) === workers.length) {
        Atomics.store(slots, 1, 1);
        Atomics.notify(slots, 1);
      }
    });
  }));
  await Promise.all(done);
  assert.equal(json(pointer).dshOwners.length, profiles.length);
  for (const DSH_HOME of profiles) {
    assert.ok(fs.existsSync(pointer));
    runHostCommand("dsh", "uninstall", { ...options, env: { ...env, DSH_HOME } });
  }
  assert.ok(!fs.existsSync(pointer));
});

test("an interrupted pointer update recovers only an exited owner's claim", t => {
  const { act, pointer, options } = fixture(t);
  act("dsh", "install");
  const dir = path.join(path.dirname(path.dirname(pointer)), ".control-center-package.lock");
  fs.mkdirSync(dir);
  const exited = spawnSync(process.execPath, ["-e", ""], {windowsHide: true});
  assert.equal(exited.status, 0);
  const claim = path.join(dir, exited.pid + "-a3316a79ce1930e3");
  fs.writeFileSync(claim, "");
  act("dsh", "uninstall");
  assert.ok(!fs.existsSync(pointer));
  assert.ok(!fs.existsSync(dir));
  fs.mkdirSync(dir);
  const foreign = path.join(dir, "not-a-lock");
  fs.writeFileSync(foreign, "retain");
  assert.equal(writeControlCenterPackagePointer(options), null);
  assert.equal(fs.readFileSync(foreign, "utf8"), "retain");
});

test("separate DSH removals that capture one pointer each retire their own owner", t => {
  const { home, options, pointer } = fixture(t);
  const homes = ["one", "two", "three"].map(name => ({
    ...options, env: { ...options.env, DSH_HOME: path.join(home, name) },
  }));
  for (const opts of homes) runHostCommand("dsh", "install", opts);
  assert.equal(json(pointer).dshOwners.length, 3);
  function remove(i) {
    runHostCommand("dsh", "uninstall", {
      ...homes[i],
      spawnSync() {
        if (i + 1 < homes.length) {
          remove(i + 1);
          assert.equal(json(pointer).dshOwners.length, i + 1);
        }
        return { status: 0 };
      },
    });
  }
  remove(0);
  assert.ok(!fs.existsSync(pointer));
});

test("a reinstall of the same home survives an overlapping removal even if a second owner leaves", t => {
  const { home, options, pointer, act } = fixture(t);
  const other = { ...options, env: { ...options.env, DSH_HOME: path.join(home, "another") } };
  act("dsh", "install");
  runHostCommand("dsh", "install", other);
  runHostCommand("dsh", "uninstall", {
    ...options,
    spawnSync() {
      act("dsh", "install");
      runHostCommand("dsh", "uninstall", other);
      return { status: 0 };
    },
  });
  assert.equal(json(pointer).dshOwners.length, 1);
  act("dsh", "uninstall");
  assert.ok(!fs.existsSync(pointer));
});

test("a second DSH install during uninstall keeps only the new profile registered", t => {
  const { home, options, pointer, act } = fixture(t);
  const second = { ...options, env: { ...options.env, DSH_HOME: path.join(home, "second") } };
  act("dsh", "install");
  const [first] = json(pointer).dshOwners;
  runHostCommand("dsh", "uninstall", {
    ...options, spawnSync() {
      runHostCommand("dsh", "install", second);
      assert.equal(json(pointer).dshOwners.length, 2);
      return { status: 0 };
    },
  });
  assert.equal(json(pointer).dshOwners.length, 1);
  assert.ok(!json(pointer).dshOwners.includes(first));
  runHostCommand("dsh", "uninstall", second);
  assert.ok(!fs.existsSync(pointer));
});

test("the last desktop host can finish cleanup after a DSH removal", t => {
  const { home, options, pointer, act } = fixture(t);
  const marker = path.join(home, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "beauticode-cursor-runner.vbs");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, "");
  act("dsh", "install");
  act("cursor", "install");
  runHostCommand("cursor", "uninstall", {
    ...options, spawnSync() {
      act("dsh", "uninstall");
      assert.deepEqual(json(pointer).dshOwners, []);
      fs.unlinkSync(marker);
      return { status: 0 };
    },
  });
  assert.ok(!fs.existsSync(pointer));
});

test("a changed or damaged owner record cannot authorize cleanup", t => {
  const { pointer, options, act } = fixture(t);
  act("dsh", "install");
  const original = json(pointer);
  const [owner] = original.dshOwners;
  for (const change of [
    { dshGenerations: null }, { dshGenerations: {} },
    { dshGenerations: { [owner]: "not-a-generation" } },
    { dshGenerations: { ...original.dshGenerations, extra: original.installationId } },
    { dshOwners: [owner, owner] },
  ]) {
    const bytes = JSON.stringify({ ...original, ...change });
    fs.writeFileSync(pointer, bytes);
    act("dsh", "uninstall");
    assert.equal(fs.readFileSync(pointer, "utf8"), bytes);
    assert.equal(writeControlCenterPackagePointer(options), null);
  }
});

test("an overlapping install cannot transfer an uninstall to another package or an unversioned owner", t => {
  const { home, options, pointer, act } = fixture(t);
  const other = { ...options, env: { ...options.env, DSH_HOME: path.join(home, "second") } };
  act("dsh", "install");
  const first = json(pointer);
  for (const legacy of [true, false]) {
    const record = { ...first };
    if (legacy) delete record.dshGenerations;
    fs.writeFileSync(pointer, JSON.stringify(record));
    let latest;
    runHostCommand("dsh", "uninstall", {
      ...options, spawnSync() {
        runHostCommand("dsh", "install", other);
        latest = json(pointer);
        if (!legacy) latest.packageRoot = home;
        fs.writeFileSync(pointer, JSON.stringify(latest));
        return { status: 0 };
      },
    });
    assert.equal(latest.dshOwners.length, 2);
    assert.deepEqual(json(pointer), latest);
  }
});

test("an abandoned empty pointer lock is recoverable without taking a fresh claim", t => {
  const { home, options, pointer, act } = fixture(t);
  const lock = path.join(home, "beautiCode", ".control-center-package.lock");
  fs.mkdirSync(lock, { recursive: true });
  assert.equal(writeControlCenterPackagePointer(options), null);
  assert.deepEqual(fs.readdirSync(lock), []);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  act("dsh", "install");
  assert.ok(fs.existsSync(pointer));
  assert.ok(!fs.existsSync(lock));
});
