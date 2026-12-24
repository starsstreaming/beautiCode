import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const MANIFEST = 'build-manifest.json';
const LEGACY_SCHEMA = 'beauticode.build/v1';
const SCHEMA = 'beauticode.build/v2';
const EMBEDDED_DSH_MANIFEST = `runtime/dsh/${MANIFEST}`;

export async function collectArtifactFiles(dest) {
  if (!(await fs.lstat(dest)).isDirectory()) throw new Error('Invalid artifact directory');
  const files = Object.create(null);
  async function visit(dir) {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      const relative = path.relative(dest, file).split(path.sep).join('/');
      if (entry.isDirectory()) {
        await visit(file);
      } else if (!entry.isFile()) {
        throw new Error(`Unsupported artifact entry: ${relative}`);
      } else if (relative !== MANIFEST) {
        files[relative] = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
      }
    }
  }
  await visit(dest);
  return files;
}

export async function writeArtifactManifest(dest, sourceRoot) {
  const pkgPath = path.join(dest, 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  pkg.files = [...new Set([...(pkg.files || []), MANIFEST])];
  await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const files = await collectArtifactFiles(dest);
  const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8', windowsHide: true });
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: sourceRoot, encoding: 'utf8', windowsHide: true });
  const receipt = { schema: SCHEMA, packageName: pkg.name, packageVersion: pkg.version, sourceCommit: rev.status === 0 ? rev.stdout.trim() : null, sourceDirty: status.status === 0 ? !!status.stdout.trim() : null, nodeVersion: process.version, files };
  await fs.writeFile(path.join(dest, MANIFEST), JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

export async function verifyArtifactManifest(dest) {
  const actual = await collectArtifactFiles(dest);
  const receipt = JSON.parse(await fs.readFile(path.join(dest, MANIFEST), 'utf8'));
  const expected = receipt?.files;
  if (![SCHEMA, LEGACY_SCHEMA].includes(receipt?.schema) || !expected ||
      typeof expected !== 'object' || Array.isArray(expected)) {
    throw new Error('Invalid artifact manifest');
  }
  // Older aggregate receipts omitted the embedded manifest but covered its payload.
  if (receipt.schema === LEGACY_SCHEMA && ['beauticode-desktop', 'beauticode-linux'].includes(receipt.packageName) &&
      !Object.hasOwn(expected, EMBEDDED_DSH_MANIFEST)) {
    await verifyArtifactManifest(path.join(dest, 'runtime', 'dsh'));
    delete actual[EMBEDDED_DSH_MANIFEST];
  }
  for (const name of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (!Object.hasOwn(expected, name) || actual[name] !== expected[name]) {
      throw new Error(`Artifact mismatch: ${name}`);
    }
  }
  return receipt;
}
