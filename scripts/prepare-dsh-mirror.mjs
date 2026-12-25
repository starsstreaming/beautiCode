import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { collectArtifactFiles, verifyArtifactManifest } from "./artifact-manifest.mjs";

const upstreamName = "beauticode-dsh";
const mirrorName = "@starsstreaming/beauticode-dsh";
const receiptName = "build-manifest.json";
const sha256 = data => createHash("sha256").update(data).digest("hex");

// The manual mirroring workflow runs on Ubuntu. Never execute package scripts.
// Preserve the legacy runtime identity: only npm package metadata is rescoped.
export async function prepareDshMirror(input, output) {
  input = path.resolve(input);
  output = path.resolve(output);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-mirror-"));
  try {
    const raw = path.join(tmp, "upstream"), stage = path.join(tmp, "stage");
    const packs = path.join(tmp, "packed"), check = path.join(tmp, "verify");
    for (const dir of [raw, packs, check]) await fs.mkdir(dir);
    const extract = (tgz, dir) => execFileSync("tar", ["-xzf", tgz, "-C", dir, "--strip-components=1"]);
    extract(input, raw);
    const pkg = JSON.parse(await fs.readFile(path.join(raw, "package.json"), "utf8"));
    assert.equal(pkg.name, upstreamName, "Unexpected upstream package");
    assert.equal(typeof pkg.version, "string", "Missing upstream version");
    const expected = await collectArtifactFiles(raw);
    // An existing but malformed receipt is not the same as a legacy receipt-less package.
    let receiptBytes;
    try { receiptBytes = await fs.readFile(path.join(raw, receiptName)); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    let upstream;
    if (receiptBytes) {
      upstream = await verifyArtifactManifest(raw);
      assert.equal(upstream.packageName, pkg.name, "Upstream receipt name mismatch");
      assert.equal(upstream.packageVersion, pkg.version, "Upstream receipt version mismatch");
    }
    await fs.cp(raw, stage, { recursive: true });
    pkg.name = mirrorName;
    pkg.publishConfig = { ...(pkg.publishConfig || {}), access: "public", registry: "https://npm.pkg.github.com" };
    const newPackage = JSON.stringify(pkg, null, 2) + "\n";
    expected["package.json"] = sha256(newPackage);
    await fs.writeFile(path.join(stage, "package.json"), newPackage);
    const archiveSha256 = sha256(await fs.readFile(input));
    let newReceipt;
    if (upstream) {
      // The mirrored bytes were NOT built from this checkout or directly from
      // the upstream SHA. Retain upstream claims only under the transform.
      const mirror = {
        schema: "beauticode.build/v2", packageName: pkg.name, packageVersion: pkg.version,
        sourceCommit: null, sourceDirty: null, nodeVersion: process.version,
        transform: { type: "npm-scope/v1", upstreamPackage: upstreamName, upstreamVersion: pkg.version,
          upstreamArchiveSha256: archiveSha256, upstreamManifestSha256: sha256(receiptBytes),
          upstreamSourceCommit: upstream.sourceCommit ?? null, upstreamSourceDirty: upstream.sourceDirty ?? null },
        files: expected,
      };
      newReceipt = JSON.stringify(mirror, null, 2) + "\n";
      await fs.writeFile(path.join(stage, receiptName), newReceipt);
    }
    execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", packs], { cwd: stage });
    const archives = await fs.readdir(packs); assert.equal(archives.length, 1);
    const artifact = path.join(packs, archives[0]); extract(artifact, check);
    // Compare all payload bytes, including files unknown to this version of the project.
    assert.deepEqual(await collectArtifactFiles(check), expected, "Mirrored payload changed unexpectedly");
    if (upstream) {
      assert.equal(await fs.readFile(path.join(check, receiptName), "utf8"), newReceipt);
      await verifyArtifactManifest(check);
    } else {
      await assert.rejects(fs.lstat(path.join(check, receiptName)), { code: "ENOENT" });
    }
    // Publish only this exact, round-tripped tarball; do not repack a directory.
    await fs.copyFile(artifact, output, constants.COPYFILE_EXCL);
    return { name: pkg.name, version: pkg.version, upstreamArchiveSha256: archiveSha256,
      receipt: upstream ? "verified transform" : "legacy (no receipt claimed)" };
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 4) throw new Error("Usage: prepare-dsh-mirror.mjs UPSTREAM.tgz NEW_OUTPUT.tgz");
  console.log(JSON.stringify(await prepareDshMirror(process.argv[2], process.argv[3])));
}
