import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  assertSafeBasename, DEFAULT_VIDEO_BASENAME, MANIFEST_NAME, MAX_IMAGE_BYTES,
  BUNDLED_GALLERY_THEME_ID, MAX_VIDEO_BYTES, MediaValidationError, normalizeBackgroundEffects, normalizeVideoPositionSec,
  SAVED_META_NAME, SCHEMA_ID, validateImageFile, validateVideoFile, mutateLibrary,
} from "./theme-core.mjs";
import { activeGenerationFence, themeIdKey as key } from "./theme-binding.mjs";

// v1 contains manifest.json and themes/<id>/{theme.json,background.json,media}.
// The index hashes every file. It never supplies a path to open.
const FORMAT = "beauticode.themes";
const MAX_THEMES = 100;
const MAX_BYTES = 2 * 1024 ** 3;
const MAX_JSON = 64 * 1024;
const sha256 = data => createHash("sha256").update(data).digest("hex");
const encode = value => JSON.stringify(value, null, 2) + "\n";

function check(condition) {
  if (!condition) throw new Error("Invalid theme archive");
}

function validId(id) {
  assertSafeBasename(id, "theme id");
  check(id.length <= 120 && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(id));
  return id;
}

function uniqueIds(ids) {
  check(Array.isArray(ids) && ids.length <= MAX_THEMES);
  const seen = new Set();
  for (const id of ids) {
    check(!seen.has(key(validId(id))));
    seen.add(key(id));
  }
  return [...ids];
}

function selection(ids, available) {
  if (ids === undefined) return available;
  const chosen = uniqueIds(ids);
  check(chosen.every(id => available.includes(id)));
  return chosen;
}

function localPath(value) {
  check(typeof value === "string" && value.trim() && !/^[\\/]{2}/.test(value));
  check(!value.split(/[\\/]/).includes(".."));
  const resolved = path.resolve(value);
  if (process.platform === "win32") {
    check(/^[a-z]:\\/i.test(resolved));
    for (const part of resolved.slice(3).split("\\").filter(Boolean)) {
      assertSafeBasename(part, "directory");
    }
  }
  return resolved;
}

// Walk from the root, including ancestors of the user-selected directory.
// Only export may create missing directories.
async function directoryAt(dir, create = false) {
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat = await fs.lstat(current).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat) {
      if (!create) return false;
      await fs.mkdir(current, { mode: 0o700 });
      stat = await fs.lstat(current);
    }
    check(stat.isDirectory() && !stat.isSymbolicLink());
  }
  return true;
}

function archivePath(store, directory) {
  const dir = localPath(directory);
  const root = path.resolve(store.paths.root ?? path.dirname(store.paths.savedDir));
  for (const [parent, child] of [[root, dir], [dir, root]]) {
    const relative = path.relative(parent, child);
    check(path.isAbsolute(relative) || relative.startsWith(".." + path.sep));
  }
  return dir;
}

async function entries(dir, limit) {
  const names = [];
  for await (const item of await fs.opendir(dir)) {
    check(names.length < limit && !item.isSymbolicLink());
    names.push(item.name);
  }
  return names.sort();
}

function sameNames(actual, expected) {
  check(actual.length === expected.length && expected.every(name => actual.includes(name)));
}

async function regular(file, limit, inventory) {
  const stat = await fs.lstat(file);
  // Only the conflict inventory may see hard links to a backup or stage.
  check(stat.isFile() && (inventory || (stat.nlink === 1 && stat.size > 0)) && stat.size <= limit);
  return stat;
}

async function readJson(file, inventory = false, limit = MAX_JSON) {
  const stat = await regular(file, limit, inventory);
  const handle = await fs.open(file, "r");
  try {
    const opened = await handle.stat();
    check(opened.ino === stat.ino && opened.dev === stat.dev && opened.size === stat.size);
    const bytes = Buffer.alloc(stat.size);
    check((await handle.read(bytes)).bytesRead === bytes.length);
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    check(value && typeof value === "object" && !Array.isArray(value));
    return { value, hash: sha256(bytes) };
  } finally {
    await handle.close();
  }
}

function timestamp(value) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value));
  return new Date(value).toISOString();
}

function metadata(raw, id, type) {
  const { name, favorite, tags, lastUsedAt } = raw;
  check(typeof name === "string" && name.trim() && name.length <= 80 &&
    !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(name));
  check(raw.type === type);
  const meta = { id, name: name.trim(), type, savedAt: timestamp(raw.savedAt) };
  if (typeof favorite === "boolean") meta.favorite = favorite;
  if (tags != null) {
    check(Array.isArray(tags) && tags.length <= 12);
    check(tags.every(tag => typeof tag === "string" && tag.trim() &&
      tag.length <= 24 && !/[\x00-\x1f\x7f/\\]/.test(tag)));
    meta.tags = [...new Set(tags.map(tag => tag.trim()))];
  }
  if (lastUsedAt != null) meta.lastUsedAt = timestamp(lastUsedAt);
  if (type === "video" && typeof raw.videoPositionSec === "number") {
    const position = normalizeVideoPositionSec(raw.videoPositionSec);
    if (position != null) meta.videoPositionSec = position;
  }
  return meta;
}

async function inspectMedia(file, kind, budget, inventory) {
  const video = kind === "video";
  const limit = video ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  const validate = video ? validateVideoFile : validateImageFile;
  let stat, result;
  try {
    stat = await regular(file, Math.min(limit, budget.remaining), inventory);
    budget.remaining -= stat.size;
    result = await validate(file, { mode: "full", maxBytes: stat.size });
  } catch (error) {
    // A damaged destination still owns its ID, but cannot identify duplicates.
    // Incoming files, structural checks and quota errors must always fail closed.
    if (inventory && (error.code === "ENOENT" || error instanceof MediaValidationError)) return null;
    throw error;
  }
  check(result.size === stat.size && result.inode === stat.ino && result.device === stat.dev);
  const name = video ? DEFAULT_VIDEO_BASENAME : "poster" + result.extension;
  return { file, name, validate, hash: result.identity, size: stat.size };
}

// Preserve a strictly bounded catalog reference, never arbitrary source paths,
// adapter settings or extra properties. No external address is ever resolved.
async function inspectTheme(parent, id, budget, { media = false, inventory = false, files } = {}) {
  const dir = path.join(parent, validId(id));
  check(await directoryAt(dir));
  const meta = await readJson(path.join(dir, SAVED_META_NAME), inventory);
  const manifest = await readJson(path.join(dir, MANIFEST_NAME), inventory);
  const { schema, generation, background: bg, updatedAt } = manifest.value;
  check(schema === SCHEMA_ID && Number.isSafeInteger(generation) && generation >= 0);
  check(bg?.type === "image" || bg?.type === "video");
  const { type, source } = bg;
  const local = source?.kind === "local";
  if (files) {
    check(meta.value.id === id && source == null);
    check(files[SAVED_META_NAME] === meta.hash && files[MANIFEST_NAME] === manifest.hash);
  }
  if (local && !media) return null;
  check(source == null || local || source.kind === "managed");
  for (const field of [bg.image, bg.video, source?.file]) {
    if (field != null) assertSafeBasename(field, "media");
  }
  let primary;
  if (local) {
    check(path.isAbsolute(source.path));
    primary = localPath(source.path);
    check(await directoryAt(path.dirname(primary)));
  } else {
    const name = source?.file ?? bg[type];
    primary = path.join(dir, assertSafeBasename(name, "primary"));
  }
  const poster = type === "image" ? primary : path.join(dir, assertSafeBasename(bg.image, "poster"));
  const image = await inspectMedia(poster, "image", budget, inventory);
  if (!image) return null;
  const assets = [image];
  const background = { type, image: image.name };
  if (type === "video") {
    const video = await inspectMedia(primary, "video", budget, inventory);
    if (!video) return null;
    background.video = video.name;
    assets.push(video);
  } else if (bg.effects != null) {
    background.effects = normalizeBackgroundEffects(bg.effects);
    check(background.effects);
  }
  if (files) {
    const expected = [SAVED_META_NAME, MANIFEST_NAME, ...assets.map(asset => asset.name)];
    sameNames(Object.keys(files), expected);
    sameNames(await entries(dir, expected.length), expected);
    for (const asset of assets) {
      check(path.basename(asset.file) === asset.name && files[asset.name] === asset.hash);
    }
  }
  const safeMeta = metadata(meta.value, id, type);
  const p = bg.provenance;
  if (p?.source === "hnnulwh" && /^skin-[a-z0-9]{8,40}$/.test(p.sourceSkinId) &&
      typeof p.sourceSkinId === "string" && typeof p.sourceVersion === "string" &&
      /^[a-zA-Z0-9.:_+-]{1,80}$/.test(p.sourceVersion)) {
    const provenance = { source: "hnnulwh", sourceSkinId: p.sourceSkinId, sourceVersion: p.sourceVersion };
    if (typeof p.onlineAvailable === "boolean") provenance.onlineAvailable = p.onlineAvailable;
    safeMeta.provenance = background.provenance = provenance;
  }
  return {
    meta: safeMeta,
    manifest: { schema, generation: 0, background, updatedAt: timestamp(updatedAt) },
    assets,
    fingerprint: sha256(JSON.stringify([type, background.effects, ...assets.map(a => a.hash)])),
  };
}

async function writeTheme(parent, id, theme, replace = false, minActiveGeneration = null) {
  const dir = path.join(parent, validId(id));
  if (replace) {
    check((await fs.lstat(dir)).isDirectory());
    await fs.rm(dir, { recursive: true });
  }
  await fs.mkdir(dir, { mode: 0o700 });
  const files = {};
  for (const asset of theme.assets) {
    const target = path.join(dir, asset.name);
    await regular(asset.file, asset.size, false);
    await fs.copyFile(asset.file, target, fs.constants.COPYFILE_EXCL);
    // Recheck the actual copy: the source may change after inspection.
    const result = await asset.validate(target, { mode: "full", maxBytes: asset.size });
    check(result.identity === asset.hash);
    files[asset.name] = result.identity;
  }
  const meta = minActiveGeneration != null ? { ...theme.meta, id, minActiveGeneration } : { ...theme.meta, id };
  for (const [name, value] of [[SAVED_META_NAME, meta], [MANIFEST_NAME, theme.manifest]]) {
    const bytes = encode(value);
    await fs.writeFile(path.join(dir, name), bytes, { flag: "wx", mode: 0o600 });
    files[name] = sha256(bytes);
  }
  return files;
}

function bundledThemeKeys(store) {
  return new Set([
    key(BUNDLED_GALLERY_THEME_ID),
    ...(store.bundledThemes ?? []).map(theme => key(theme.id)),
  ]);
}

async function savedIds(store, savedDir) {
  if (!await directoryAt(savedDir)) return [];
  const bundled = bundledThemeKeys(store);
  return uniqueIds(await entries(savedDir, MAX_THEMES)).filter(id => !bundled.has(key(id)));
}

export async function exportThemes(store, options = {}) {
  return store.withExclusiveMutation(() => exportLocked(store, options));
}

async function exportLocked(store, { directory, ids, media = false }) {
  try {
    check(typeof media === "boolean");
    const dir = archivePath(store, directory);
    const savedDir = store.paths.savedDir;
    const chosen = selection(ids, await savedIds(store, savedDir));
    const budget = { remaining: MAX_BYTES };
    const themes = [];
    const items = [];
    for (const id of chosen) {
      const theme = await inspectTheme(savedDir, id, budget, { media });
      if (theme) themes.push(theme);
      items.push({ id, action: theme ? "export" : "skip-local" });
    }
    await directoryAt(dir, true);
    await entries(dir, 0); // Refuse to merge into an existing non-empty directory.
    const parent = path.join(dir, "themes");
    await fs.mkdir(parent, { mode: 0o700 });
    try {
      const index = { format: FORMAT, version: 1, themes: [] };
      for (const theme of themes) {
        const id = theme.meta.id;
        index.themes.push({ id, files: await writeTheme(parent, id, theme) });
      }
      await fs.writeFile(path.join(dir, "manifest.json"), encode(index), { flag: "wx", mode: 0o600 });
    } catch (error) {
      await fs.rm(parent, { recursive: true, force: true });
      throw error;
    }
    return { version: 1, exported: themes.length, skipped: items.length - themes.length, items };
  } catch {
    throw new Error("Theme export failed. Check the selection, media, limits and empty destination.");
  }
}

async function readArchive(dir, ids) {
  check(await directoryAt(dir));
  sameNames(await entries(dir, 2), ["manifest.json", "themes"]);
  const { value } = await readJson(path.join(dir, "manifest.json"), false, 256 * 1024);
  check(value.format === FORMAT && value.version === 1 && Array.isArray(value.themes));
  const available = uniqueIds(value.themes.map(entry => entry.id));
  const chosen = selection(ids, available);
  const parent = path.join(dir, "themes");
  check(await directoryAt(parent));
  sameNames(await entries(parent, MAX_THEMES), available);
  const budget = { remaining: MAX_BYTES };
  const themes = [];
  for (const id of chosen) {
    const { files } = value.themes.find(entry => entry.id === id);
    check(files && typeof files === "object" && !Array.isArray(files));
    themes.push(await inspectTheme(parent, id, budget, { files }));
  }
  return themes;
}

// Match the transaction's on-disk quotas, including an old poster or unused
// media that a replace removes. Never follow a saved theme's external source.
async function storedSizes(savedDir) {
  const sizes = new Map();
  if (!await directoryAt(savedDir)) return sizes;
  for (const id of uniqueIds(await entries(savedDir, MAX_THEMES))) {
    const dir = path.join(savedDir, id);
    check(await directoryAt(dir));
    let bytes = 0;
    for (const name of await entries(dir, 32)) {
      if (name === MANIFEST_NAME || name === SAVED_META_NAME) continue;
      const stat = await fs.lstat(path.join(dir, name));
      check(stat.isFile());
      bytes += stat.size;
    }
    sizes.set(id, bytes);
  }
  return sizes;
}

async function planImport(store, savedDir, themes, mode) {
  const sizes = await storedSizes(savedDir);
  const bytes = () => [...sizes.values()].reduce((a, b) => a + b, 0);
  const withinQuota = () => sizes.size <= store.maxSavedThemes && bytes() <= store.maxSavedBytes;
  check(withinQuota());
  const bundled = bundledThemeKeys(store);
  const existing = [...sizes.keys()].filter(id => !bundled.has(key(id)));
  const byId = new Map(existing.map(id => [key(id), id]));
  // Reserve later selections too, so a generated copy cannot displace one.
  const occupied = new Set([...byId.keys(), ...bundled, ...themes.map(theme => key(theme.meta.id))]);
  const fingerprints = new Map();
  const budget = { remaining: MAX_BYTES };
  // Never resolve the library's local references during import. A local theme
  // still occupies its id. Confirmation rebuilds this inventory under the store lease.
  for (const id of existing) {
    const theme = await inspectTheme(savedDir, id, budget, { inventory: true });
    if (theme) fingerprints.set(key(id), theme.fingerprint);
  }
  const items = [];
  let planned = 0;
  for (const theme of themes) {
    const { id } = theme.meta;
    const match = byId.get(key(id));
    const duplicate = [...fingerprints.values()].includes(theme.fingerprint);
    const reserved = bundled.has(key(id));
    let targetId = match ?? id;
    let action = "import";
    if (mode === "copy" && (match || reserved)) {
      let suffix = 1;
      const base = "theme-" + sha256(id).slice(0, 32) + "-copy-";
      do {
        targetId = base + suffix++;
      } while (occupied.has(key(targetId)));
      occupied.add(key(targetId));
      action = "copy";
    } else if (mode === "replace" && match) {
      action = "replace";
    } else if (reserved || match || (duplicate && mode !== "copy")) {
      action = "skip";
    }
    items.push({ id, targetId, type: theme.meta.type, action, conflict: Boolean(match || reserved), duplicate });
    if (action === "skip") continue;
    sizes.set(targetId, theme.assets.reduce((n, asset) => n + asset.size, 0));
    byId.set(key(targetId), targetId);
    fingerprints.set(key(targetId), theme.fingerprint);
    planned++;
  }
  check(withinQuota());
  return { version: 1, preview: true, mode, imported: 0, planned, skipped: themes.length - planned, items };
}

export async function importThemes(store, { directory, ids, mode = "keep", confirm = false } = {}) {
  try {
    check(["keep", "copy", "replace"].includes(mode) && typeof confirm === "boolean");
    const themes = await readArchive(archivePath(store, directory), ids);
    if (!themes.length) {
      return { version: 1, preview: !confirm, mode, imported: 0, planned: 0, skipped: 0, items: [] };
    }
    if (!confirm) {
      const pendingPath = store.paths.root ? path.join(store.paths.root, ".library-pending") : null;
      const lstatOpt = (target, opts) => fs.lstat(target, opts).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (pendingPath && await lstatOpt(pendingPath)) check(false);
      const savedBefore = await lstatOpt(store.paths.savedDir, { bigint: true });
      if (savedBefore) check(savedBefore.isDirectory() && !savedBefore.isSymbolicLink());
      const plan = await planImport(store, store.paths.savedDir, themes, mode);
      const savedAfter = await lstatOpt(store.paths.savedDir, { bigint: true });
      if (savedBefore || savedAfter) {
        check(
          Boolean(savedBefore && savedAfter) &&
          savedAfter.isDirectory() && !savedAfter.isSymbolicLink() &&
          savedBefore.dev === savedAfter.dev && savedBefore.ino === savedAfter.ino,
        );
      }
      if (pendingPath && await lstatOpt(pendingPath)) check(false);
      return plan;
    }
    return await store.withExclusiveMutation(async () => {
      await store.init();
      const plan = await planImport(store, store.paths.savedDir, themes, mode);
      // A confirmed no-op must not clone the library or retain a redundant snapshot.
      if (plan.planned) {
        const active = await store.readActiveManifest();
        await mutateLibrary(store, async savedDir => {
          check(path.resolve(savedDir) !== path.resolve(store.paths.savedDir));
          for (const [i, item] of plan.items.entries()) {
            if (item.action === "skip") continue;
            const replace = item.action === "replace";
            const existingMeta = replace && active?.background
              ? (await readJson(path.join(savedDir, validId(item.targetId), SAVED_META_NAME), true, 256 * 1024)).value
              : null;
            const fence = activeGenerationFence(active, item.targetId, existingMeta);
            await writeTheme(savedDir, item.targetId, themes[i], replace, fence);
          }
        });
      }
      return { ...plan, preview: false, imported: plan.planned };
    });
  } catch {
    throw new Error("Theme import failed. Check the archive, selection, conflicts and storage limits.");
  }
}
