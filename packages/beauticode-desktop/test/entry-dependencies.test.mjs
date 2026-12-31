import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stageDesktopAggregate } from "../../../scripts/pack-desktop-aggregate.mjs";
import test from "node:test";
import { getHostStatus, HOSTS } from "../src/index.mjs";

const entries = [
  ["dsh/bin/beauticode-dsh", ["dsh"]],
  ["codex/xdg-autostart.mjs", ["codex"]],
  ["desktop/scripts/xdg-autostart.mjs", ["cursor", "doubao", "doubaowork"]],
  ...[
    "guardian-process", "owned-file", "windows-owned-env", "workbuddy-guardian",
    "workbuddy-install-transaction", "workbuddy-linux-wiring", "workbuddy-windows-wiring", "xdg-autostart",
  ].map(module => ["workbuddy/scripts/" + module + ".mjs", ["workbuddy"]]),
];

for (const [file, affected] of entries) {
  test("missing " + file + " only invalidates its consumers", () => {
    const exists = p => !p.replaceAll("\\", "/").endsWith("/" + file);
    for (const host of HOSTS) {
      const status = getHostStatus(host, { exists, home: "/isolated", env: {}, readFile: () => "" });
      assert.equal(status.runtimeReady, !affected.includes(host), host);
      assert.deepEqual(status.missingRuntime, affected.includes(host) ? [file] : [], host);
    }
  });
}

test("the staged CLI identifies each missing runtime file in isolation", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-runtime-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await stageDesktopAggregate(root, { build: false });
  const cli = await import(pathToFileURL(path.join(root, "src", "index.mjs")));
  const opts = { home: root, env: {}, runtimeRoot: path.join(root, "runtime") };
  for (const [file, affected] of entries) {
    const target = path.join(opts.runtimeRoot, file);
    const moved = target + ".fixture";
    await fs.rename(target, moved);
    try {
      for (const host of cli.HOSTS) {
        assert.deepEqual(cli.getHostStatus(host, opts).missingRuntime, affected.includes(host) ? [file] : [], host);
      }
      await fs.mkdir(target);
      for (const host of affected) {
        assert.deepEqual(cli.getHostStatus(host, opts).missingRuntime, [file], "a directory cannot satisfy a runtime file");
      }
    } finally {
      await fs.rmdir(target).catch(error => { if (error.code !== "ENOENT") throw error; });
      await fs.rename(moved, target);
    }
  }
});

test("untrusted manifest keys cannot add paths outside a host's compiled modules", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-manifest-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, "runtime");
  const base = "runtime/desktop/packages/adapter-cursor/dist/";
  const files = Object.fromEntries(["../../unrelated.js", "nested/../outside.js", "other.txt",
    "C:/other.js", "extra.js"].map(item => [base + item, "0".repeat(64)]));
  await fs.writeFile(path.join(root, "build-manifest.json"), JSON.stringify({
    schema: "beauticode.build/v2", packageName: "beauticode-desktop", files,
  }));
  const status = getHostStatus("cursor", { runtimeRoot, home: root, env: {} });
  assert.deepEqual(status.missingRuntime.filter(file => /unrelated|outside|other|extra/.test(file)),
    ["desktop/packages/adapter-cursor/dist/extra.js"]);
});

test("a staged runtime reports missing compiled dependencies only for their consumers", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-runtime-deps-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await stageDesktopAggregate(root, { build: false });
  const cli = await import(pathToFileURL(path.join(root, "src", "index.mjs")));
  const opts = { home: root, env: {}, runtimeRoot: path.join(root, "runtime") };
  const inventory = JSON.parse(await fs.readFile(path.join(root, "build-manifest.json"), "utf8"));
  const shared = ["cursor", "doubao", "doubaowork"];
  for (const [file, affected] of [
    ["dsh/vendor/adapter-dsh/session.js", ["dsh"]],
    ["codex/vendor/adapter-codex/launch.js", ["codex"]],
    ["workbuddy/packages/adapter-workbuddy/dist/launch.js", ["workbuddy"]],
    ["desktop/packages/adapter-desktop-cdp/dist/startup-repair.js", shared],
    ["desktop/packages/adapter-cursor/dist/spec.js", ["cursor"]],
    ["desktop/packages/core/dist/media-health.js", shared],
  ]) {
    assert.ok(inventory.files["runtime/" + file], file);
    const target = path.join(opts.runtimeRoot, file);
    await fs.rename(target, target + ".fixture");
    try {
      for (const host of cli.HOSTS) {
        assert.deepEqual(cli.getHostStatus(host, opts).missingRuntime, affected.includes(host) ? [file] : [], host);
      }
    } finally { await fs.rename(target + ".fixture", target); }
  }
});
