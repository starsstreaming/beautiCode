import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageDshPlugin } from "../../../scripts/pack-dsh-plugin.mjs";
import { runCli } from "../cli.js";
import { writePatch, removePatch, packageInsert } from "../profile-patch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

test("install, repair and remove retain an indented YAML document's sibling and end marker", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-document-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "cordis.patch.yml");
  const original = "# profile\n---\n  - insert:\n      - id: user-plugin\n... # end\n";
  await fs.writeFile(file, original);
  await writePatch(file, packageInsert("beauticode-dsh"));
  const installed = await fs.readFile(file, "utf8");
  assert.match(installed, /^  - insert:\n      - id: beauticode-bridge/m);
  assert.ok(installed.endsWith("... # end\n"));
  await writePatch(file, packageInsert("beauticode-dsh"));
  assert.equal(await fs.readFile(file, "utf8"), installed);
  assert.equal(await removePatch(file), true);
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("install and removal preserve a profile that points at a different dependency", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-other-dep-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const profile = path.join(home, "profiles", "web");
  await fs.mkdir(profile, { recursive: true });
  const manifest = JSON.stringify({ dependencies: { "beauticode-dsh": "link:./another-copy" } });
  const patch = "# existing profile\n[]\n";
  await fs.writeFile(path.join(profile, "package.json"), manifest);
  await fs.writeFile(path.join(profile, "cordis.patch.yml"), patch);
  for (const args of [[], ["--remove"]]) {
    await assert.rejects(runCli([...args, "--dsh-home", home]), /DSH 依赖属于其他安装/);
    assert.equal(await fs.readFile(path.join(profile, "package.json"), "utf8"), manifest);
    assert.equal(await fs.readFile(path.join(profile, "cordis.patch.yml"), "utf8"), patch);
    assert.deepEqual(await fs.readdir(home), ["profiles"]);
  }
});

test("staged npm plugin is a self-contained DSH bundle with a vendored engine", async () => {
  const dest = path.join(os.tmpdir(), `bc-dsh-pack-${process.pid}`);
  await stageDshPlugin(dest, { build: false });
  const pkg = JSON.parse(await fs.readFile(path.join(dest, "package.json"), "utf8"));
  assert.equal(pkg.name, "beauticode-dsh");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pkg.bin["beauticode-dsh"], "bin/beauticode-dsh");
  assert.equal(await fs.readFile(path.join(dest, "cordis.patch.yml"), "utf8").then((text) => text.includes("beauticode-bridge")), true);
  const adapter = path.join(dest, "vendor", "adapter-dsh", "index.js");
  const canvas = path.join(dest, "themes", "internal-beyond", "bg-canvas-4k.webp");
  const license = path.join(dest, "LICENSE");
  await fs.access(adapter);
  await fs.access(path.join(dest, "browser-injection.mjs"));
  await fs.access(path.join(dest, "transport.js"));
  await fs.access(path.join(dest, "readability.js"));
  await fs.access(canvas);
  for (const oldAsset of ["bg-canvas.png", "bg-canvas-4k.png"]) {
    await assert.rejects(fs.access(path.join(dest, "themes", "internal-beyond", oldAsset)), { code: "ENOENT" });
  }
  assert.match(await fs.readFile(license, "utf8"), /MIT License/);
  const session = await import(pathToFileURL(adapter).href);
  assert.equal(typeof session.DshSession, "function");
  await fs.rm(dest, { recursive: true, force: true });
});

test("staged DSH root export resolves its vendored core without a workspace", async () => {
  const dest = path.join(os.tmpdir(), `bc-dsh-root-export-${process.pid}`);
  try {
    await stageDshPlugin(dest, { build: false });
    const plugin = await import(pathToFileURL(path.join(dest, "index.mjs")).href);
    assert.equal(plugin.name, "beauticode-bridge");
    assert.equal(plugin.bridgeProtocol, 4);
    for (const name of ["gallery-host.mjs", "control-client.mjs"]) {
      assert.doesNotMatch(await fs.readFile(path.join(dest, name), "utf8"), /@beauticode\/core/);
    }
  } finally {
    await fs.rm(dest, { recursive: true, force: true });
  }
});

test("npx installer writes a DSH home patch without a web profile", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-npx-"));
  const dshHome = path.join(root, "dsh");
  const pluginHome = path.join(root, "plugin");
  await runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]);
  const patch = await fs.readFile(path.join(dshHome, "cordis.patch.yml"), "utf8");
  assert.match(patch, /id: beauticode-bridge/);
  assert.match(patch, /file:/);
  await fs.access(path.join(pluginHome, "index.mjs"));
  await fs.access(path.join(pluginHome, "vendor", "adapter-dsh", "index.js"));
  await runCli(["--remove", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  await assert.rejects(() => fs.access(pluginHome));
  await fs.rm(root, { recursive: true, force: true });
});

test("installer backs up and deduplicates its own duplicate loader entries", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-dedupe-"));
  try {
    const dshHome = path.join(root, "dsh");
    const web = path.join(dshHome, "profiles", "web");
    const pluginHome = path.join(root, "plugin");
    await fs.mkdir(web, { recursive: true });
    await fs.writeFile(path.join(web, "package.json"), JSON.stringify({ dependencies: {} }), "utf8");
    await fs.writeFile(path.join(web, "cordis.patch.yml"), [
      "- insert:",
      "    - id: unrelated-plugin",
      "      name: unrelated",
      "      options:",
      "        []",
      "      rules:",
      "        - id: beauticode-bridge",
      "    - id: beauticode-bridge",
      "      name: old-a",
      "      inject: [webServer]",
      "- insert:",
      "    - id: beauticode-bridge",
      "      name: old-b",
      "      inject: [webServer]",
      "",
    ].join("\n"), "utf8");
    await runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]);
    const patch = await fs.readFile(path.join(web, "cordis.patch.yml"), "utf8");
    // This profile has no beautiCode bundle, so one usable overlay survives.
    assert.equal((patch.match(/^    - id:\s*beauticode-bridge/gm) || []).length, 1);
    assert.match(patch, /rules:\n        - id: beauticode-bridge/);
    assert.match(patch, /id:\s*unrelated-plugin/);
    assert.match(patch, /options:\n        \[\]/);
    const pluginPatch = await fs.readFile(path.join(pluginHome, "cordis.patch.yml"), "utf8");
    assert.equal((pluginPatch.match(/id:\s*beauticode-bridge/g) || []).length, 1);
    const backups = (await fs.readdir(web)).filter((name) => name.includes("beauticode-backup"));
    assert.equal(backups.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const scenario of ["EPERM", "EBUSY", "persistent", "restore blocked"]) {
  test("DSH directory handoff: " + scenario, async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-handoff-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const args = ["--dsh-home", home];
    const profile = path.join(home, "profiles", "web");
    const link = path.join(profile, "node_modules", "beauticode-dsh");
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.writeFile(path.join(profile, "package.json"), '{"dependencies":{}}');
    const { dest } = await runCli(args);
    const config = path.join(profile, "package.json");
    const before = await fs.readFile(config, "utf8");
    const theme = path.join(home, "theme.json");
    await fs.writeFile(theme, "custom");
    await fs.writeFile(path.join(dest, "old.txt"), "old");
    const rename = fs.rename.bind(fs);
    let installs = 0, restores = 0, backup;
    const transient = scenario.startsWith("E");
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === dest) backup = to;
      if (to === dest) {
        const rollback = from === backup;
        if (rollback) restores++; else installs++;
        if (rollback ? scenario === "restore blocked" : !transient || installs === 1) {
          throw Object.assign(new Error("occupied"), { code: transient ? scenario : "EBUSY" });
        }
      }
      return rename(from, to);
    });
    if (transient) {
      assert.equal((await runCli(args)).dest, dest);
      assert.equal(installs, 2);
      assert.equal(restores, 0);
    } else {
      const blocked = scenario === "restore blocked";
      await assert.rejects(runCli(args), err => blocked
        ? err.message.includes("恢复未完成") && err.message.includes(backup)
        : err.message.includes("occupied"));
      assert.equal(installs, 4);
      assert.equal(restores, blocked ? 4 : 1);
      assert.equal(await fs.readFile(path.join(blocked ? backup : dest, "old.txt"), "utf8"), "old");
    }
    if (scenario !== "restore blocked") {
      assert.equal(await fs.realpath(link), await fs.realpath(dest));
      await fs.access(path.join(link, "index.mjs"));
    }
    assert.equal(await fs.readFile(theme, "utf8"), "custom");
    assert.equal(await fs.readFile(config, "utf8"), before);
  });
}

test("installer follows the selected DSH home junction and reuses its existing plugin link", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-relocated-home-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "dsh");
  const alias = path.join(root, ".dsh");
  const plugin = path.join(home, "plugins", "beauticode-dsh");
  const profile = path.join(home, "profiles", "web");
  const link = path.join(profile, "node_modules", "beauticode-dsh");
  const type = process.platform === "win32" ? "junction" : "dir";
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(home, alias, type);
  await fs.writeFile(path.join(profile, "package.json"), JSON.stringify({ dependencies: {} }));
  await runCli(["--dsh-home", home]);
  await fs.unlink(link);
  await fs.symlink(path.join(alias, "plugins", "beauticode-dsh"), link, type);
  const oldManifest = { dependencies: { "beauticode-dsh": "link:" + path.join(alias, "plugins", "beauticode-dsh").replaceAll("\\", "/") } };
  await fs.writeFile(path.join(profile, "package.json"), JSON.stringify(oldManifest));
  const result = await runCli(["--dsh-home", alias]);
  assert.equal(await fs.realpath(result.dest), await fs.realpath(plugin));
  assert.equal(await fs.realpath(link), await fs.realpath(plugin));
  await fs.writeFile(path.join(profile, "package.json"), JSON.stringify(oldManifest));
  await runCli(["--remove", "--dsh-home", alias]);
});

test("retry restores the expected dangling link and preserves an unrelated dangling link", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-retry-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const profile = path.join(home, "profiles", "web");
  const dest = path.join(home, "plugins", "beauticode-dsh");
  const link = path.join(profile, "node_modules", "beauticode-dsh");
  const type = process.platform === "win32" ? "junction" : "dir";
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.writeFile(path.join(profile, "package.json"), "{}");
  await fs.writeFile(path.join(profile, "cordis.patch.yml"), "# header\n  [] # seed\n");
  await fs.symlink(path.join(home, "elsewhere"), link, type);
  await assert.rejects(runCli(["--dsh-home", home]), /插件链接属于其他安装/);
  await fs.unlink(link);
  await fs.symlink(dest, link, type);
  await runCli(["--dsh-home", home]);
  assert.equal(await fs.realpath(link), await fs.realpath(dest));
  assert.doesNotMatch(await fs.readFile(path.join(profile, "cordis.patch.yml"), "utf8"), /\[\] # seed/);
});

test("installer refuses to overwrite or remove an unrelated plugin-home directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-plugin-home-guard-"));
  try {
    const dshHome = path.join(root, "dsh");
    const pluginHome = path.join(root, "existing");
    const sentinel = path.join(pluginHome, "keep.txt");
    await fs.mkdir(pluginHome, { recursive: true });
    await fs.writeFile(sentinel, "user data", "utf8");

    await assert.rejects(
      runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]),
      /拒绝覆盖不属于 beautiCode/,
    );
    assert.equal(await fs.readFile(sentinel, "utf8"), "user data");

    await assert.rejects(
      runCli(["--remove", "--dsh-home", dshHome, "--plugin-home", pluginHome]),
      /拒绝移除不属于 beautiCode/,
    );
    assert.equal(await fs.readFile(sentinel, "utf8"), "user data");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("plugin upgrades stage first and retain a rollback directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-plugin-upgrade-"));
  try {
    const dshHome = path.join(root, "dsh");
    const pluginHome = path.join(root, "plugin");
    await runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]);
    await fs.writeFile(path.join(pluginHome, "user-data.txt"), "keep for rollback", "utf8");
    await fs.rm(path.join(pluginHome, "vendor", "adapter-dsh", "index.js"));

    await runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]);
    await fs.access(path.join(pluginHome, "vendor", "adapter-dsh", "index.js"));
    await assert.rejects(() => fs.access(path.join(pluginHome, "user-data.txt")));
    const backups = (await fs.readdir(root)).filter((name) => name.startsWith("plugin.beauticode-backup-"));
    assert.equal(backups.length, 1);
    assert.equal(
      await fs.readFile(path.join(root, backups[0], "user-data.txt"), "utf8"),
      "keep for rollback",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("A04: packaged reinstall verifies actual file hashes, repairs tampered/missing/corrupt installs, and preserves themes and web/desktop wiring", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a04-manifest-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pkgDir = path.join(root, "staged-pkg");
  const dshHome = path.join(root, "dsh-home");
  const pluginHome = path.join(dshHome, "plugins", "beauticode-dsh");
  const dataRoot = path.join(root, "user-data");
  await stageDshPlugin(pkgDir, { build: false });

  // Prepare Web + Desktop profiles with existing user deps and user theme data.
  for (const name of ["web", "desktop"]) {
    const pdir = path.join(dshHome, "profiles", name);
    await fs.mkdir(pdir, { recursive: true });
    await fs.writeFile(
      path.join(pdir, "package.json"),
      JSON.stringify({ dependencies: { "user-custom-plugin": "^1.0.0" } }, null, 2),
      "utf8",
    );
  }
  await fs.mkdir(path.join(dataRoot, "hosts", "dsh", "themes"), { recursive: true });
  await fs.writeFile(path.join(dataRoot, "hosts", "dsh", "themes", "saved.json"), '{"keep":true}', "utf8");

  const { runCli: runPackagedCli } = await import(pathToFileURL(path.join(pkgDir, "cli.js")).href);

  // 1. Fresh install copies and wires both web & desktop profiles.
  const first = await runPackagedCli(["--profile", "all", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(first.copied, true);
  assert.equal(first.patches.length, 2);

  // 2. Intact same-version reinstall reuses verified installation.
  const intact = await runPackagedCli(["--profile", "all", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(intact.copied, false);

  // 3. Single-file corruption (console.js) with identical package.json & build-manifest.json triggers reinstall.
  const originalConsole = await fs.readFile(path.join(pluginHome, "console.js"), "utf8");
  await fs.writeFile(path.join(pluginHome, "console.js"), "// tampered\n", "utf8");
  const repairedConsole = await runPackagedCli(["--profile", "all", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(repairedConsole.copied, true);
  assert.equal(await fs.readFile(path.join(pluginHome, "console.js"), "utf8"), originalConsole);

  // 4. Single-file corruption inside vendor/ triggers reinstall.
  const vendorFile = path.join(pluginHome, "vendor", "core", "index.js");
  const originalVendor = await fs.readFile(vendorFile, "utf8");
  await fs.writeFile(vendorFile, "// broken vendor\n", "utf8");
  const repairedVendor = await runPackagedCli(["--profile", "all", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(repairedVendor.copied, true);
  assert.equal(await fs.readFile(vendorFile, "utf8"), originalVendor);

  // 5. Missing file triggers reinstall.
  await fs.rm(path.join(pluginHome, "client.js"));
  const repairedMissing = await runPackagedCli(["--profile", "all", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(repairedMissing.copied, true);
  await fs.access(path.join(pluginHome, "client.js"));

  // 6. Corrupted installed build-manifest.json triggers reinstall.
  await fs.writeFile(path.join(pluginHome, "build-manifest.json"), "{broken", "utf8");
  const repairedManifest = await runPackagedCli(["--profile", "all", "--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(repairedManifest.copied, true);

  // 7a. Corrupted incoming build-manifest.json aborts BEFORE replacing existing working install.
  const badManifestPkg = path.join(root, "bad-manifest-pkg");
  await fs.cp(pkgDir, badManifestPkg, { recursive: true });
  await fs.writeFile(path.join(badManifestPkg, "build-manifest.json"), "{broken", "utf8");
  const { runCli: runBadManifestCli } = await import(pathToFileURL(path.join(badManifestPkg, "cli.js")).href);
  await assert.rejects(
    () => runBadManifestCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]),
    /插件包清单无效或已损坏/,
  );
  assert.equal(await fs.readFile(path.join(pluginHome, "console.js"), "utf8"), originalConsole);

  // 7b. Corrupted incoming file during upgrade aborts BEFORE replacing existing install.
  const badPayloadPkg = path.join(root, "bad-payload-pkg");
  await fs.cp(pkgDir, badPayloadPkg, { recursive: true });
  await fs.writeFile(path.join(badPayloadPkg, "console.js"), "// bad incoming\n", "utf8");
  const badInstallTarget = path.join(root, "rollback-plugin");
  await fs.cp(pluginHome, badInstallTarget, { recursive: true });
  await fs.writeFile(path.join(badInstallTarget, "console.js"), "// previous valid custom build\n", "utf8");
  const { runCli: runBadPayloadCli } = await import(pathToFileURL(path.join(badPayloadPkg, "cli.js")).href);
  await assert.rejects(
    () => runBadPayloadCli(["--dsh-home", path.join(root, "dsh-rollback"), "--plugin-home", badInstallTarget]),
    /构建清单不一致/,
  );
  assert.equal(
    await fs.readFile(path.join(badInstallTarget, "console.js"), "utf8"),
    "// previous valid custom build\n",
  );

  // 8. Verify packaged dependencies load cleanly & user themes + Web/Desktop wiring remain intact.
  const loaded = await import(pathToFileURL(path.join(pluginHome, "index.mjs")).href);
  assert.equal(loaded.name, "beauticode-bridge");
  assert.equal(await fs.readFile(path.join(dataRoot, "hosts", "dsh", "themes", "saved.json"), "utf8"), '{"keep":true}');
  for (const name of ["web", "desktop"]) {
    const pkg = JSON.parse(await fs.readFile(path.join(dshHome, "profiles", name, "package.json"), "utf8"));
    assert.equal(pkg.dependencies["user-custom-plugin"], "^1.0.0");
    assert.ok(String(pkg.dependencies["beauticode-dsh"]).startsWith("link:"));
    const patch = await fs.readFile(path.join(dshHome, "profiles", name, "cordis.patch.yml"), "utf8");
    assert.match(patch, /id: beauticode-bridge/);
  }
});

test("A04: source dev mode without build-manifest.json never treats missing evidence as verified reuse", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-a04-srcdev-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dshHome = path.join(root, "dsh");
  const pluginHome = path.join(root, "plugin");
  const first = await runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(first.copied, true);
  await fs.writeFile(path.join(pluginHome, "console.js"), "// drifted\n", "utf8");
  const second = await runCli(["--dsh-home", dshHome, "--plugin-home", pluginHome]);
  assert.equal(second.copied, true);
  assert.notEqual(await fs.readFile(path.join(pluginHome, "console.js"), "utf8"), "// drifted\n");
});
