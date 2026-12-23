#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export const officialSha256 = "2824abd7641c66119d4d2777bffb87875eed423415bcea84763cb7e944053412";
const schema = "beauticode.rollback/v1";
const usage = [
  "node scripts/rollback.mjs",
  "  backup  --root DIR --backup NEW_DIR [--apply]",
  "  verify  --backup DIR [--sha256 MANIFEST_HASH]",
  "  restore --root ORIGINAL_DIR --backup DIR [--sha256 MANIFEST_HASH] [--to NEW_DIR] [--apply]",
  "  package --tarball OFFICIAL_1.0.1.tgz --to NEW_DIR [--apply]",
].join("\n");

export function sha256(file) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let count;
    while ((count = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function checkName(name) {
  if (/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
    throw new Error("Unsafe path component: " + name);
  }
}

// Require an existing, link-free parent. Never create intermediate user paths.
function location(value, type, filename = false) {
  if (!value?.trim() || /^[/\\]{2}/.test(value)) throw new Error("Expected a local path");
  const full = path.resolve(value);
  const base = path.parse(full).root;
  if (full === base) throw new Error("Refusing filesystem root");
  let current = base;
  for (const name of full.slice(base.length).split(path.sep)) {
    checkName(name);
    current = path.join(current, name);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (current === full && !stat && type !== "existing") {
      return path.join(fs.realpathSync.native(path.dirname(full)), name);
    }
    if (current === full && type === "new") throw new Error("Destination already exists: " + full);
    if (!stat || stat.isSymbolicLink() ||
        !(filename && current === full ? stat.isFile() : stat.isDirectory())) {
      throw new Error("Missing, linked or invalid path: " + current);
    }
  }
  return fs.realpathSync.native(full);
}

function separate(...paths) {
  for (const [i, a] of paths.entries()) {
    for (const [j, b] of paths.entries()) {
      if (i === j) continue;
      const rel = path.relative(a, b);
      if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)) {
        throw new Error("Overlapping paths: " + a + " / " + b);
      }
    }
  }
}

function inventory(root) {
  const entries = [];
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      checkName(name);
      const key = prefix + name;
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        entries.push([key, null]);
        visit(file, key + "/");
      } else if (stat.isFile()) {
        entries.push([key, sha256(file)]);
      } else {
        throw new Error("Link or special entry: " + key);
      }
    }
  }
  visit(root, "");
  return entries;
}

function compare(expected, actual) {
  const before = new Map(expected);
  const after = new Map(actual);
  return [
    ...actual.filter(([key, hash]) => before.get(key) !== hash)
      .map(([key]) => [before.has(key) ? "modified" : "added", key]),
    ...expected.filter(([key]) => !after.has(key)).map(([key]) => ["deleted", key]),
  ];
}

function assertSame(root, expected) {
  if (compare(expected, inventory(root)).length) throw new Error("Verification failed: " + root);
}

function copyNew(source, target, entries) {
  fs.mkdirSync(target, { mode: 0o700 });
  for (const [key, hash] of entries) {
    const destination = path.join(target, key);
    if (hash === null) fs.mkdirSync(destination, { mode: 0o700 });
    else fs.copyFileSync(path.join(source, key), destination, fs.constants.COPYFILE_EXCL);
  }
  assertSame(target, entries);
}

function verifiedBackup(backup, pin) {
  const file = location(path.join(backup, "manifest.json"), "existing", true);
  const digest = sha256(file);
  if (pin !== undefined && digest !== pin) throw new Error("Manifest SHA-256 mismatch");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  const data = location(path.join(backup, "data"), "existing");
  // Use only paths discovered on disk, never a path supplied by a manifest.
  const entries = inventory(data);
  if (manifest.schema !== schema || typeof manifest.root !== "string" ||
      JSON.stringify(entries) !== JSON.stringify(manifest.entries)) {
    throw new Error("Backup verification failed");
  }
  return { digest, data, entries, root: manifest.root };
}

function unpack(bytes, target) {
  fs.mkdirSync(target, { mode: 0o700 });
  const result = spawnSync("tar", ["-xkzf", "-", "-C", target], {
    input: bytes, windowsHide: true, encoding: "utf8",
  });
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr);
  const dir = path.join(target, "package");
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  if (pkg.name !== "beauticode-desktop" || !pkg.version) throw new Error("Unexpected package");
  return { dir, version: pkg.version };
}

export function rollback(argv, report = console.log) {
  const [command, ...args] = argv;
  if (!command || command === "--help") return report(usage);
  const fields = {
    backup: ["root", "backup", "apply"],
    verify: ["backup", "sha256"],
    restore: ["root", "backup", "sha256", "to", "apply"],
    package: ["tarball", "to", "apply"],
  };
  if (!Object.hasOwn(fields, command)) throw new Error(usage);
  const options = Object.fromEntries(fields[command].map(key =>
    [key, { type: key === "apply" ? "boolean" : "string" }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length) throw new Error("Duplicate or invalid argument");
  const plan = details => report({ command, dryRun: !values.apply, ...details });

  if (command === "package") {
    const file = location(values.tarball, "existing", true);
    const to = location(values.to, "new");
    const bytes = fs.readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex") !== officialSha256) {
      throw new Error("Official tarball SHA-256 mismatch");
    }
    plan({ file, to, sha256: officialSha256, action: "extract only" });
    if (!values.apply) return;
    const result = unpack(bytes, to);
    if (result.version !== "1.0.1") throw new Error("Unexpected rollback version");
    return report(result);
  }

  const backup = location(values.backup, command === "backup" ? "new" : "existing");
  if (command === "backup") {
    const root = location(values.root, "existing");
    separate(root, backup);
    const entries = inventory(root);
    if (entries.some(([key]) => key.split("/").some(part => [
      ".beauticode-commit-in-progress", ".beauticode-commit.json", ".library-pending", ".manager.lock", "store.lock",
    ].includes(part)))) {
      throw new Error("Store transaction in progress");
    }
    plan({ root, backup, entries: entries.length, action: "copy and verify" });
    if (!values.apply) return;
    fs.mkdirSync(backup, { mode: 0o700 });
    copyNew(root, path.join(backup, "data"), entries);
    assertSame(root, entries);
    fs.writeFileSync(path.join(backup, "manifest.json"), JSON.stringify({ schema, root, entries }),
      { flag: "wx", mode: 0o600 });
    return report({ verified: true, sha256: verifiedBackup(backup).digest });
  }

  const saved = verifiedBackup(backup, values.sha256);
  if (command === "verify") {
    return report({ verified: true, root: saved.root, entries: saved.entries.length, sha256: saved.digest });
  }
  const root = location(values.root, "optional");
  if (path.relative(root, saved.root) !== "") throw new Error("Original root mismatch");
  const to = values.to === undefined ? null : location(values.to, "new");
  separate(root, backup, ...(to ? [to] : []));
  const conflicts = fs.existsSync(root) ? compare(saved.entries, inventory(root)) : [["deleted", "."]];
  const action = to ? "restore separate copy" : conflicts.length ? "blocked" : "already identical";
  plan({ root, backup, to, action, conflicts, sha256: saved.digest });
  if (!to && conflicts.length) throw new Error("Original changed. Specify --to NEW_DIR");
  if (!values.apply || !to) return;
  copyNew(saved.data, to, saved.entries);
  return report({ verified: true, restored: to });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    rollback(process.argv.slice(2), result =>
      console.log(typeof result === "string" ? result : JSON.stringify(result)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
