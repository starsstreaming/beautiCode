#!/usr/bin/env node
/**
 * One-line installer: npx beauticode-dsh
 *
 * Copies this package to a stable local folder and writes the DSH patch so
 * `dsh web` loads beautiCode. Does not start DeepSeek Harness.
 */
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { backupPatch, checkOverlayForInstall, fileUriInsert, hasBridge, packageInsert, removePatch, writePatch } from "./profile-patch.mjs";

function findPackageRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < 5; i += 1) {
    if (
      fs.existsSync(path.join(dir, "package.json")) &&
      fs.existsSync(path.join(dir, "index.mjs"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return startDir;
}

const here = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)));
const pluginName = "beauticode-dsh";

function argValue(argv, name) {
  const idx = argv.indexOf(name);
  if (idx === -1) return null;
  const value = argv[idx + 1];
  return value && !value.startsWith("--") ? value : null;
}

function defaultDataRoot() {
  if (process.env.BEAUTICODE_DATA_ROOT) return process.env.BEAUTICODE_DATA_ROOT;
  if (process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "beautiCode");
  }
  return path.join(os.homedir(), ".beauticode");
}

function defaultDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

function defaultPluginHome(dshHome) {
  return path.join(path.resolve(dshHome), "plugins", pluginName);
}

// The aggregate and its bundled DSH plugin have independent release numbers.
// Compare numeric components before touching the plugin or any profile.
function comparePluginVersions(left, right) {
  const parse = (value) => typeof value === "string" && value.length <= 256 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i]) ? 1 : -1;
  }
  if (!a[4] || !b[4]) return Number(!a[4]) - Number(!b[4]);
  const x = a[4].split("."), y = b[4].split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i]);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx) return BigInt(x[i]) > BigInt(y[i]) ? 1 : -1;
    return x[i] > y[i] ? 1 : -1;
  }
  return x.length - y.length;
}

async function assertNoDowngrade(target, incomingPkg) {
  const installed = JSON.parse(await fsp.readFile(path.join(target, "package.json"), "utf8"));
  if (comparePluginVersions(installed.version, incomingPkg.version) > 0) {
    throw new Error("已安装的 DSH 插件 " + installed.version + " 高于包内版本 " +
      incomingPkg.version + "，已保留现有插件。请更新安装包，或先明确卸载插件再回退。");
  }
}

async function checkPluginVersions(opts) {
  const target = path.resolve(opts.pluginHome);
  const { owned } = await assertPluginHomeTarget(target);
  const incoming = JSON.parse(await fsp.readFile(path.join(here, "package.json"), "utf8"));
  if (owned) await assertNoDowngrade(target, incoming);
  const legacy = opts.legacyPluginHome;
  if (legacy && path.resolve(legacy) !== target && await entryExists(legacy)) {
    await assertPluginHomeTarget(legacy, { forRemoval: true });
    await assertNoDowngrade(legacy, incoming);
  }
}

async function checkProfileOverlays(opts) {
  const overlays = opts.profiles.filter(profile => fs.existsSync(profile.pkg)).map(profile => profile.patch);
  if (opts.web) overlays.push(path.join(opts.dshHome, "cordis.patch.yml"));
  for (const file of overlays) {
    await assertNoSymlinkAncestors(file);
    if (!(await entryExists(file))) continue;
    if ((await fsp.lstat(file)).isSymbolicLink()) throw new Error("拒绝读取链接配置。");
    checkOverlayForInstall(await fsp.readFile(file, "utf8"));
  }
}

function isPathRoot(target) {
  return path.resolve(target) === path.parse(path.resolve(target)).root;
}

async function assertNoSymlinkAncestors(target) {
  let current = path.dirname(path.resolve(target));
  while (true) {
    try {
      if ((await fsp.lstat(current)).isSymbolicLink()) {
        throw new Error(`拒绝在符号链接目录下操作插件目录：${current}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function isDirectory(target) {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isManagedPluginDirectory(target) {
  if (!(await isDirectory(target))) return false;
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(target, "package.json"), "utf8"));
    return (
      [pluginName, "@beauticode/dsh-plugin"].includes(pkg.name) &&
      fs.existsSync(path.join(target, "index.mjs")) &&
      fs.existsSync(path.join(target, "cordis.patch.yml")) &&
      hasBridge(await fsp.readFile(path.join(target, "cordis.patch.yml"), "utf8"))
    );
  } catch {
    return false;
  }
}

async function assertPluginHomeTarget(target, { forRemoval = false } = {}) {
  const resolved = path.resolve(target);
  if (isPathRoot(resolved) || resolved === path.resolve(here)) {
    throw new Error(`拒绝使用不安全的插件目录：${resolved}`);
  }
  await assertNoSymlinkAncestors(resolved);
  let stat;
  try {
    stat = await fsp.lstat(resolved, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, owned: false };
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`拒绝操作符号链接插件目录：${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`插件目录不是目录：${resolved}`);
  }
  const owned = await isManagedPluginDirectory(resolved);
  if (forRemoval && !owned) {
    throw new Error(`拒绝移除不属于 beautiCode 的插件目录：${resolved}`);
  }
  if (!owned) {
    const entries = await fsp.readdir(resolved);
    if (entries.length > 0) {
      throw new Error(`拒绝覆盖不属于 beautiCode 的非空插件目录：${resolved}`);
    }
  }
  return { exists: true, owned, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
}

function legacyDefaultPluginHome() {
  return path.join(defaultDataRoot(), "plugin");
}

async function moveDirectory(source, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.lstat(target);
      throw new Error("目标目录已被占用：" + target);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await fsp.rename(source, target);
      return;
    } catch (error) {
      if (attempt >= 3 || !["EPERM", "EBUSY"].includes(error.code)) throw error;
      await delay(50 * 2 ** attempt);
    }
  }
}

async function backupDirectory(target) {
  const base = `${target}.beauticode-backup-${Date.now()}`;
  let backup = base;
  let suffix = 0;
  while (await entryExists(backup)) backup = `${base}-${++suffix}`;
  await moveDirectory(target, backup);
  return backup;
}

function shouldCopy(source) {
  const relative = path.relative(here, source);
  if (relative.startsWith("test") || relative.includes(`${path.sep}test${path.sep}`)) {
    return false;
  }
  if (relative.endsWith(".test.mjs")) return false;
  return true;
}

const VALID_MANIFEST_SCHEMAS = new Set(["beauticode.build/v1", "beauticode.build/v2"]);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const REQUIRED_MANIFEST_FILES = Object.freeze([
  "package.json",
  "index.mjs",
  "console.js",
  "client.js",
  "vendor/adapter-dsh/index.js",
  "vendor/core/index.js",
]);

function isSafeManifestRelativePath(relative) {
  if (typeof relative !== "string" || !relative || relative.startsWith("/") || relative.includes("\\")) {
    return false;
  }
  const segments = relative.split("/");
  return segments.every((segment) => segment && segment !== "." && segment !== "..");
}

async function parseTrustedManifest(manifestPath, expectedPkg) {
  try {
    const stat = await fsp.lstat(manifestPath);
    if (!stat.isFile()) return null;
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    if (
      !manifest ||
      typeof manifest !== "object" ||
      Array.isArray(manifest) ||
      !VALID_MANIFEST_SCHEMAS.has(manifest.schema) ||
      manifest.packageName !== expectedPkg?.name ||
      manifest.packageVersion !== expectedPkg?.version ||
      !manifest.files ||
      typeof manifest.files !== "object" ||
      Array.isArray(manifest.files)
    ) {
      return null;
    }
    for (const required of REQUIRED_MANIFEST_FILES) {
      if (!Object.hasOwn(manifest.files, required)) return null;
    }
    for (const [relative, digest] of Object.entries(manifest.files)) {
      if (!isSafeManifestRelativePath(relative) || typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) {
        return null;
      }
    }
    return manifest;
  } catch {
    return null;
  }
}

async function verifyDirectoryAgainstManifest(rootDir, manifest) {
  const resolvedRoot = path.resolve(rootDir);
  for (const [relative, expectedHash] of Object.entries(manifest.files)) {
    const targetFile = path.join(resolvedRoot, ...relative.split("/"));
    const rel = path.relative(resolvedRoot, targetFile);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    let stat;
    try {
      stat = await fsp.lstat(targetFile);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    let actualHash;
    try {
      actualHash = crypto.createHash("sha256").update(await fsp.readFile(targetFile)).digest("hex");
    } catch {
      return false;
    }
    if (actualHash !== expectedHash) return false;
  }
  return true;
}

function sameManifestFileMap(left, right) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * Verify that `dest` matches the incoming package's trusted build-manifest.json
 * by hashing every declared file on disk (entrypoints, scripts, and vendor/).
 * Source-tree dev installs without a manifest never claim a verified match and
 * always re-stage atomically instead of treating missing evidence as valid.
 */
export async function verifyInstalledPlugin(dest, incomingDir = here) {
  try {
    const incoming = JSON.parse(await fsp.readFile(path.join(incomingDir, "package.json"), "utf8"));
    const installed = JSON.parse(await fsp.readFile(path.join(dest, "package.json"), "utf8"));
    if (
      incoming.name !== installed.name ||
      incoming.version !== installed.version ||
      !fs.existsSync(path.join(dest, "index.mjs")) ||
      !fs.existsSync(path.join(dest, "vendor", "adapter-dsh", "index.js"))
    ) {
      return false;
    }
    const incomingManifestPath = path.join(incomingDir, "build-manifest.json");
    if (!fs.existsSync(incomingManifestPath)) {
      return false;
    }
    const incomingManifest = await parseTrustedManifest(incomingManifestPath, incoming);
    if (!incomingManifest) return false;
    const installedManifest = await parseTrustedManifest(path.join(dest, "build-manifest.json"), installed);
    if (!installedManifest) return false;
    if (
      incomingManifest.schema !== installedManifest.schema ||
      incomingManifest.sourceCommit !== installedManifest.sourceCommit ||
      !sameManifestFileMap(incomingManifest.files, installedManifest.files)
    ) {
      return false;
    }
    return await verifyDirectoryAgainstManifest(dest, incomingManifest);
  } catch {
    return false;
  }
}

async function sameInstalledVersion(dest) {
  return verifyInstalledPlugin(dest, here);
}

async function copyPackage(dest) {
  const target = path.resolve(dest);
  const snapshot = async () => {
    const current = await assertPluginHomeTarget(target);
    const metadata = current.owned
      ? crypto.createHash("sha256").update(await fsp.readFile(path.join(target, "package.json"))).digest("hex")
      : null;
    return { ...current, metadata };
  };
  const initial = await snapshot();
  if (await sameInstalledVersion(target)) return false;

  const incomingManifestPath = path.join(here, "build-manifest.json");
  let trustedIncomingManifest = null;
  if (fs.existsSync(incomingManifestPath)) {
    const incomingPkg = JSON.parse(await fsp.readFile(path.join(here, "package.json"), "utf8"));
    trustedIncomingManifest = await parseTrustedManifest(incomingManifestPath, incomingPkg);
    if (!trustedIncomingManifest) {
      throw new Error("插件包清单无效或已损坏，已中止安装并保留现有插件。");
    }
  }

  const parent = path.dirname(target);
  await fsp.mkdir(parent, { recursive: true });
  const stage = path.join(
    parent,
    `.${path.basename(target)}.beauticode-stage-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  let backup = null;
  try {
    await fsp.cp(here, stage, {
      recursive: true,
      filter: (source) => shouldCopy(source),
    });
    await ensureEngine(stage);
    if (trustedIncomingManifest && !(await verifyDirectoryAgainstManifest(stage, trustedIncomingManifest))) {
      throw new Error("插件包内容与构建清单不一致，已中止安装并保留现有插件。");
    }
    // A directory or package installed during staging is not our old version.
    // Leave it in place, including a newly created empty directory.
    const latest = await snapshot();
    if (initial.identity !== latest.identity || initial.metadata !== latest.metadata) {
      throw new Error("复制期间插件目录发生变化，已保留当前目录：" + target);
    }
    if (initial.exists) backup = await backupDirectory(target);
    await moveDirectory(stage, target);
    return true;
  } catch (error) {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    if (backup) {
      try {
        await moveDirectory(backup, target);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError],
          `插件安装失败：${error.message}；旧版恢复未完成：${restoreError.message}。备份已保留在 ${backup}`);
      }
    }
    throw error;
  }
}

async function removeLegacyManagedPlugin(legacyHome, currentHome) {
  if (!legacyHome) return false;
  const legacy = path.resolve(legacyHome);
  if (legacy === path.resolve(currentHome) || !fs.existsSync(legacy)) return false;
  const target = await assertPluginHomeTarget(legacy, { forRemoval: true });
  if (!target.owned) return false;
  const backup = await backupDirectory(legacy);
  // Keep the backup: an interrupted migration can be rolled back by the user.
  void backup;
  return true;
}

async function ensureEngine(dest) {
  const vendor = path.join(dest, "vendor", "adapter-dsh", "index.js");
  if (fs.existsSync(vendor)) return;
  const packPath = path.resolve(here, "../../scripts/pack-dsh-plugin.mjs");
  if (!fs.existsSync(packPath)) {
    throw new Error("插件包不完整：缺少本机导入引擎。请重新执行 npx beauticode-dsh。");
  }
  const { stageEngineInto } = await import(pathToFileURL(packPath).href);
  await stageEngineInto(dest);
}

function pluginLinkPath(webProfile) {
  return path.join(webProfile, "node_modules", pluginName);
}

function legacyPluginLinkPath(webProfile) {
  return path.join(webProfile, "node_modules", "@beauticode", "dsh-plugin");
}

function linkSpecFor(pluginHome) {
  return `link:${path.resolve(pluginHome).replaceAll("\\", "/")}`;
}

async function sameDirectory(left, right) {
  if (path.relative(left, right) === "") return true;
  try {
    return path.relative(await fsp.realpath(left), await fsp.realpath(right)) === "";
  } catch {
    return false;
  }
}

async function sameLinkTarget(link, dest) {
  try {
    const stat = await fsp.lstat(link);
    if (stat.isSymbolicLink()) {
      const target = path.resolve(path.dirname(link), await fsp.readlink(link));
      return sameDirectory(target, dest);
    }
    if (stat.isDirectory()) {
      return path.resolve(link) === path.resolve(dest);
    }
  } catch {
    return false;
  }
  return false;
}

// A dangling symlink has a live directory entry even though fs.existsSync
// (which follows the link) reports false. Use lstat so leftover plugin links
// are detected and cleaned instead of making fsp.symlink fail with EEXIST.
async function entryExists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function linkPluginIntoProfile(webProfile, dest) {
  const link = pluginLinkPath(webProfile);
  const legacy = legacyPluginLinkPath(webProfile);
  if (await entryExists(legacy)) {
    if (!(await isOwnedPluginLink(legacy))) {
      throw new Error(`拒绝替换不属于 beautiCode 的插件链接：${legacy}`);
    }
    await removeOwnedPluginEntry(legacy);
  }
  await fsp.mkdir(path.dirname(link), { recursive: true });
  if (await entryExists(link)) {
    if (await sameLinkTarget(link, dest)) return;
    if (!(await isOwnedPluginLink(link, dest))) {
      throw new Error(`拒绝替换不属于 beautiCode 的插件链接：${link}`);
    }
    await removeOwnedPluginEntry(link);
  }
  const type = process.platform === "win32" ? "junction" : "dir";
  await fsp.symlink(path.resolve(dest), link, type);
}

async function isOwnedPluginLink(link, expectedTarget) {
  try {
    const stat = await fsp.lstat(link);
    if (stat.isSymbolicLink()) {
      if (expectedTarget) return await sameLinkTarget(link, expectedTarget);
      const target = await fsp.realpath(link).catch(() => null);
      return target ? await isManagedPluginDirectory(target) : false;
    }
    return stat.isDirectory() && (await isManagedPluginDirectory(link));
  } catch {
    return false;
  }
}

async function removeOwnedPluginEntry(target) {
  const stat = await fsp.lstat(target);
  if (stat.isSymbolicLink()) {
    await fsp.unlink(target);
    return;
  }
  if (!stat.isDirectory() || !(await isManagedPluginDirectory(target))) {
    throw new Error(`拒绝移除不属于 beautiCode 的插件条目：${target}`);
  }
  await fsp.rm(target, { recursive: true, force: true });
}

async function ensureWebPackageDep(webPackage, pluginHome) {
  const raw = await fsp.readFile(webPackage, "utf8");
  const json = JSON.parse(raw);
  if (!json.dependencies || typeof json.dependencies !== "object" || Array.isArray(json.dependencies)) {
    json.dependencies = {};
  }
  const spec = linkSpecFor(pluginHome);
  const hadLegacy = Object.prototype.hasOwnProperty.call(
    json.dependencies,
    "@beauticode/dsh-plugin",
  );
  delete json.dependencies["@beauticode/dsh-plugin"];
  const current = json.dependencies[pluginName];
  const bundles = json.dsh?.profile?.bundles;
  const loadsPluginBundle = Array.isArray(bundles) && bundles.includes(pluginName);
  if (current === spec && !hadLegacy) return loadsPluginBundle;
  json.dependencies[pluginName] = spec;
  await fsp.writeFile(webPackage, `${JSON.stringify(json, null, 2)}\n`, "utf8");
  return loadsPluginBundle;
}

const DSH_UI_PROFILES = ["web", "desktop"];

function uiProfileDirs(dshHome, selection) {
  const names = selection === "all" ? DSH_UI_PROFILES : [selection];
  return names.map((name) => ({
    name,
    dir: path.join(dshHome, "profiles", name),
    patch: path.join(dshHome, "profiles", name, "cordis.patch.yml"),
    pkg: path.join(dshHome, "profiles", name, "package.json"),
  }));
}

async function checkProfileWiring(opts) {
  const homePatch = path.join(opts.dshHome, "cordis.patch.yml");
  if (opts.web) await assertNoSymlinkAncestors(homePatch);
  if (opts.web && await entryExists(homePatch) && (await fsp.lstat(homePatch)).isSymbolicLink()) {
    throw new Error("拒绝改写链接指向的 DSH 配置：" + homePatch);
  }
  for (const { dir: profile, pkg: manifest, patch: profilePatch } of opts.profiles) {
    const link = pluginLinkPath(profile);
    const legacy = legacyPluginLinkPath(profile);
    for (const entry of [link, legacy, manifest, profilePatch]) {
      await assertNoSymlinkAncestors(entry);
      if (entry !== link && entry !== legacy && await entryExists(entry) && (await fsp.lstat(entry)).isSymbolicLink()) {
        throw new Error("拒绝改写链接指向的 DSH 配置：" + entry);
      }
    }
    for (const entry of [link, legacy]) {
      if (await entryExists(entry) && !(await isOwnedPluginLink(entry, entry === link ? opts.pluginHome : undefined))) {
        throw new Error("DSH 插件链接属于其他安装：" + entry);
      }
    }
    if (fs.existsSync(profilePatch)) hasBridge(await fsp.readFile(profilePatch, "utf8"));
    if (!fs.existsSync(manifest)) continue;
    const pkg = JSON.parse(await fsp.readFile(manifest, "utf8"));
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
      throw new Error("无效的 DSH package.json，必须是 JSON 对象：" + manifest);
    }
    const { dependencies } = pkg;
    if (dependencies === undefined) continue;
    if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) {
      throw new Error("无效的 DSH dependencies 配置。");
    }
    for (const name of [pluginName, "@beauticode/dsh-plugin"]) {
      if (!Object.hasOwn(dependencies, name)) continue;
      const value = dependencies[name];
      if (typeof value === "string" && value.startsWith("link:") && value.length > 5) {
        const target = path.resolve(profile, value.slice(5));
        if (await sameDirectory(opts.pluginHome, target)) continue;
        if (opts.legacyPluginHome && await sameDirectory(opts.legacyPluginHome, target) && await isManagedPluginDirectory(target)) continue;
      }
      throw new Error("DSH 依赖属于其他安装：" + name);
    }
  }
}

async function removeWebPackageDep(webPackage) {
  if (!fs.existsSync(webPackage)) return false;
  const json = JSON.parse(await fsp.readFile(webPackage, "utf8"));
  let changed = false;
  for (const name of [pluginName, "@beauticode/dsh-plugin"]) {
    if (json.dependencies && Object.hasOwn(json.dependencies, name)) {
      delete json.dependencies[name];
      changed = true;
    }
  }
  const bundles = json.dsh?.profile?.bundles;
  if (Array.isArray(bundles)) {
    const remaining = bundles.filter((name) => name !== pluginName && name !== "@beauticode/dsh-plugin");
    if (remaining.length !== bundles.length) {
      json.dsh.profile.bundles = remaining;
      changed = true;
    }
  }
  if (!changed) return false;
  await fsp.writeFile(webPackage, `${JSON.stringify(json, null, 2)}\n`, "utf8");
  return true;
}

async function install(opts) {
  const activeProfiles = opts.profiles.filter((profile) => fs.existsSync(profile.pkg));
  if ((!opts.web || opts.profiles.length > 1) && activeProfiles.length !== opts.profiles.length) {
    throw new Error("Create all selected profiles before installing.");
  }
  const dest = path.resolve(opts.pluginHome);
  await checkProfileOverlays(opts);
  await checkPluginVersions(opts);
  const dshHome = path.resolve(opts.dshHome);
  const homePatch = path.join(dshHome, "cordis.patch.yml");

  const copied = await copyPackage(dest);
  await ensureEngine(dest);
  const indexFile = path.join(dest, "index.mjs");
  if (!fs.existsSync(indexFile)) {
    throw new Error(`缺少插件入口：${indexFile}`);
  }

  if (activeProfiles.length > 0) {
    const pluginPatch = path.join(dest, "cordis.patch.yml");
    const pluginShipsBridge =
      fs.existsSync(pluginPatch) && hasBridge(await fsp.readFile(pluginPatch, "utf8"));
    const writtenPatches = [];
    for (const profile of activeProfiles) {
      await linkPluginIntoProfile(profile.dir, dest);
      const loadsPluginBundle = await ensureWebPackageDep(profile.pkg, dest);
      if (loadsPluginBundle && pluginShipsBridge) {
        // DSH composes only the bundles listed by this profile. Keep its
        // existing bundle mount and back up any redundant overlay entry.
        if (fs.existsSync(profile.patch)) {
          const profilePatch = await fsp.readFile(profile.patch, "utf8");
          if (hasBridge(profilePatch, { unconfiguredOnly: true })) {
            await backupPatch(profile.patch);
            await removePatch(profile.patch);
          }
        }
      } else {
        await writePatch(profile.patch, packageInsert(pluginName));
      }
      writtenPatches.push(profile.patch);
    }
    if (opts.web && fs.existsSync(homePatch)) {
      const homeRaw = await fsp.readFile(homePatch, "utf8");
      if (hasBridge(homeRaw, { unconfiguredOnly: true })) await removePatch(homePatch);
    }
    const migrated = await migrateLegacyPlugin(opts, dest);
    for (const patchFile of writtenPatches) {
      console.log(`已写入 ${patchFile}`);
    }
    console.log(copied ? `插件已安装到 ${dest}` : `已复用已安装的插件 ${dest}`);
    if (migrated) console.log("已迁移 1.0.5 的旧插件目录，已保留主题数据。");
    const webConfigured = activeProfiles.some(profile => profile.name === "web");
    if (webConfigured) console.log("请自己运行：npx @deepseek-ai/dsh web");
    else console.warn("仅已配置 desktop。web 尚未配置，创建 web 配置档后请重新运行安装器。");
    return { dest, copied, patch: writtenPatches[0], patches: writtenPatches, webConfigured };
  }

  await fsp.mkdir(dshHome, { recursive: true });
  await writePatch(homePatch, fileUriInsert(pathToFileURL(indexFile).href));
  const migrated = await migrateLegacyPlugin(opts, dest);
  console.log(`DSH web profile 还不存在，已写入 ${homePatch}`);
  console.log(copied ? `插件已安装到 ${dest}` : `已复用已安装的插件 ${dest}`);
  if (migrated) console.log("已迁移 1.0.5 的旧插件目录，已保留主题数据。");
  console.log("请自己运行：npx @deepseek-ai/dsh web");
  return { dest, copied, patch: homePatch };
}

// An unselected profile may still use the same physical plugin. Reading its
// references here never makes its overlay or dependency a preflight gate.
async function sharedPluginInUse(opts, dest) {
  for (const profile of uiProfileDirs(opts.dshHome, "all")) {
    if (opts.profiles.some(selected => selected.name === profile.name)) continue;
    for (const link of [pluginLinkPath(profile.dir), legacyPluginLinkPath(profile.dir)]) {
      if (await sameLinkTarget(link, dest)) return true;
    }
    try {
      const pkg = JSON.parse(await fsp.readFile(profile.pkg, "utf8"));
      for (const name of [pluginName, "@beauticode/dsh-plugin"]) {
        const dep = pkg.dependencies?.[name];
        if (typeof dep === "string" && dep.startsWith("link:") &&
            await sameDirectory(path.resolve(profile.dir, dep.slice(5)), dest)) return true;
      }
    } catch (error) { if (error.code !== "ENOENT") return true; }
  }
  return !opts.web && fs.existsSync(path.join(opts.dshHome, "cordis.patch.yml"));
}

async function migrateLegacyPlugin(opts, dest) {
  if (!opts.legacyPluginHome || !await entryExists(opts.legacyPluginHome)) return false;
  if (await sharedPluginInUse(opts, opts.legacyPluginHome)) return false;
  return removeLegacyManagedPlugin(opts.legacyPluginHome, dest);
}

async function uninstall(opts) {
  const dshHome = path.resolve(opts.dshHome);
  const dest = path.resolve(opts.pluginHome);
  const pluginTarget = await assertPluginHomeTarget(dest, { forRemoval: true });
  const profiles = opts.profiles;
  const homePatch = path.join(dshHome, "cordis.patch.yml");
  // Parse every document before removing the first dependency or link.
  // hasBridge uses the same single-document parser as removePatch.
  for (const patch of [...(opts.web ? [homePatch] : []), ...profiles.map(profile => profile.patch)]) {
    if (await entryExists(patch)) hasBridge(await fsp.readFile(patch, "utf8"));
  }
  const removed = [];
  for (const profile of profiles) {
    if (await removePatch(profile.patch)) {
      removed.push(`${profile.name} patch`);
    }
    if (await removeWebPackageDep(profile.pkg)) {
      removed.push(`${profile.name} package.json`);
    }
    for (const link of [pluginLinkPath(profile.dir), legacyPluginLinkPath(profile.dir)]) {
      if (await entryExists(link)) {
        const expected = link === pluginLinkPath(profile.dir) ? dest : undefined;
        if (await isOwnedPluginLink(link, expected)) {
          await removeOwnedPluginEntry(link);
          removed.push(link);
        }
      }
    }
  }
  if (opts.web && await removePatch(homePatch)) {
    removed.push("home patch");
  }
  if (pluginTarget.exists && !await sharedPluginInUse(opts, dest)) {
    await removeOwnedPluginEntry(dest);
    removed.push(dest);
  }
  console.log(removed.length ? `已移除：${removed.join("、")}` : "没有可移除的 beautiCode 插件接线。");
  return { removed };
}

export async function runCli(argv = process.argv.slice(2)) {
  // Validate the entire command before resolving paths or installing anything.
  const actions = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dsh-home' || arg === '--plugin-home' || arg === '--profile') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error(`Missing value for ${arg}`);
      i += 1;
    } else if (['--help', '-h', '--version', '-v', '--remove', '--status'].includes(arg)) {
      actions.push(arg === '-h' ? '--help' : arg === '-v' ? '--version' : arg);
    } else {
      throw new Error(`Unknown argument: ${arg}. Use --help.`);
    }
  }
  if (new Set(actions).size > 1) throw new Error('Conflicting actions. Use --help.');
  const action = actions[0] || 'install';
  if (action === '--help') {
    const help = 'Usage: beauticode-dsh [--remove] [--profile web|desktop|all] [--dsh-home PATH] [--plugin-home PATH]\nDefault profile: web. No action: install. --help: show help. --version: show version. --status: inspect plugin files without writing.\nUse a dedicated plugin directory. It must never be the DSH home or its parent.\nInstallation does not launch DeepSeek Harness.';
    console.log(help);
    return { help };
  }
  if (action === '--version') {
    const { version } = JSON.parse(await fsp.readFile(path.join(here, 'package.json'), 'utf8'));
    console.log(version);
    return { version };
  }
  const selection = argValue(argv, "--profile") || "web";
  if (![...DSH_UI_PROFILES, "all"].includes(selection) || argv.filter(value => value === "--profile").length > 1) {
    throw new Error("Specify --profile web, desktop or all once.");
  }
  const selectedHome = argValue(argv, "--dsh-home") || defaultDshHome();
  // A relocated DSH home defines the installation boundary. Guard its child paths separately.
  const dshHome = await fsp.realpath(selectedHome).catch(error => {
    if (error.code === "ENOENT") return selectedHome;
    throw error;
  });
  const requestedPluginHome = argValue(argv, "--plugin-home");
  const pluginHome = requestedPluginHome || defaultPluginHome(dshHome);
  const opts = {
    profiles: uiProfileDirs(dshHome, selection), web: selection !== "desktop",
    dshHome,
    pluginHome,
    legacyPluginHome: requestedPluginHome ? null : legacyDefaultPluginHome(),
  };
  if (action === "install") {
    await checkPluginVersions(opts);
    // Installation locks create their parent. Reject malformed profiles
    // before making a new directory, then recheck under the actual locks.
    await checkProfileOverlays(opts);
  }
  if (action === '--status') {
    const filesPresent = await isManagedPluginDirectory(path.resolve(pluginHome));
    const result = {ok:true,pluginHome:path.resolve(pluginHome),filesPresent,state:filesPresent?'plugin-files-present':'not-installed',wiring:'not-verified',liveVerified:false};
    console.log(JSON.stringify(result,null,2));
    return result;
  }
  return withInstallationLocks(opts, action === "--remove");
}

// Serialize cooperating CLI writers by both profile root and plugin target.
// A custom target can be shared by multiple DSH homes and vice versa.
async function withInstallationLocks(opts, removing) {
  const target = path.resolve(opts.pluginHome);
  // The entire plugin directory may be replaced or removed. Neither the
  // profile root nor its wiring lock can safely live inside that directory.
  const relative = path.relative(target, path.resolve(opts.dshHome));
  if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
    throw new Error("--plugin-home 不能等于或包含 --dsh-home，请使用独立的插件子目录。");
  }
  await assertPluginHomeTarget(target, {forRemoval:removing});
  await checkProfileWiring(opts);
  const vendor = new URL("./vendor/core/file-lock.js", import.meta.url);
  const { acquireFileLock } = await import(fs.existsSync(vendor) ? vendor.href :
    new URL("../../packages/core/dist/file-lock.js", import.meta.url).href);
  const locks = [
    path.join(opts.dshHome, ".beauticode-wiring.lock"),
    path.join(path.dirname(target), "." + path.basename(target) + ".beauticode-install.lock"),
  ];
  const leases = [];
  try {
    for (const lock of [...new Set(locks)].sort()) {
      leases.push(await acquireFileLock(lock, {purpose:"DSH install"}));
    }
    await checkProfileWiring(opts);
    const before = await wiringState(opts);
    try {
      return removing ? await uninstall(opts) : await install(opts);
    } catch (error) {
      const after = await wiringState(opts);
      const changed = Object.keys(before).filter(key => before[key] !== after[key]);
      if (!changed.length) throw error;
      throw new Error(`${error.message}。操作未完成，以下项目已改变，请检查并恢复：${changed.join("、")}`, {cause:error});
    }
  } finally {
    await Promise.all(leases.map(lease => lease.release()));
  }
}

async function wiringState(opts) {
  const state = {};
  async function record(key, file) {
    try {
      const stat = await fsp.lstat(file, {bigint:true});
      if (stat.isSymbolicLink()) state[key] = "link:" + await fsp.readlink(file);
      else if (stat.isFile()) state[key] = crypto.createHash("sha256").update(await fsp.readFile(file)).digest("hex");
      else state[key] = "dir:" + stat.ino + ":" + stat.birthtimeNs;
    } catch (error) {
      state[key] = error.code === "ENOENT" ? null : "unknown:" + error.code;
    }
  }
  await record("插件目录", path.resolve(opts.pluginHome));
  if (opts.web) await record("全局补丁", path.join(opts.dshHome, "cordis.patch.yml"));
  for (const profile of opts.profiles) {
    await record(profile.name + " package.json", profile.pkg);
    await record(profile.name + " 补丁", profile.patch);
    await record(profile.name + " 链接", pluginLinkPath(profile.dir));
    await record(profile.name + " 旧链接", legacyPluginLinkPath(profile.dir));
  }
  return state;
}

const launchedDirectly =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() ===
    import.meta.url.toLowerCase();
if (launchedDirectly) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
