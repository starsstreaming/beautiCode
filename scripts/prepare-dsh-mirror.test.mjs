import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { prepareDshMirror } from "./prepare-dsh-mirror.mjs";
import { verifyArtifactManifest, writeArtifactManifest } from "./artifact-manifest.mjs";

const digest = data => createHash("sha256").update(data).digest("hex");
for (const mode of ["no-receipt", "with-receipt", "invalid-receipt"]) {
  test("offline scope transformation: " + mode, { skip: process.platform !== "linux" }, async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mirror-test-"));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const pkg = path.join(tmp, "raw"), unpack = path.join(tmp, "unpack");
    await fs.mkdir(pkg); await fs.mkdir(unpack);
    const f = name => path.join(pkg, name), receiptName = "build-manifest.json";
    const body = "export const value = 42;\n";
    await fs.writeFile(f("package.json"), JSON.stringify({name:"beauticode-dsh",version:"1.2.3",files:["lib.js"]}) + "\n");
    await fs.writeFile(f("lib.js"), body);
    let upstream;
    if (mode !== "no-receipt") {
      // A historical source identifier unrelated to the checkout running this workflow.
      upstream = await writeArtifactManifest(pkg, tmp);
      upstream.sourceCommit = "a".repeat(40); upstream.sourceDirty = false;
      await fs.writeFile(f(receiptName), JSON.stringify(upstream));
    }
    if (mode === "invalid-receipt") await fs.appendFile(f("lib.js"), "// changed since packing\n");
    execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--pack-destination", tmp], { cwd: pkg, stdio:"pipe" });
    const archive = path.join(tmp,"beauticode-dsh-1.2.3.tgz"), out = path.join(tmp,"scoped.tgz");
    if (mode === "invalid-receipt") {
      await assert.rejects(prepareDshMirror(archive,out), /Artifact mismatch: lib.js/);
      await assert.rejects(fs.stat(out), {code:"ENOENT"}); return;
    }
    const result = await prepareDshMirror(archive,out);
    assert.equal(result.name, "@starsstreaming/beauticode-dsh");
    execFileSync("tar", ["-xzf", out, "-C", unpack, "--strip-components=1"]);
    const scoped = JSON.parse(await fs.readFile(path.join(unpack,"package.json")));
    assert.equal(scoped.name, result.name); assert.equal(scoped.version,"1.2.3");
    assert.equal(scoped.publishConfig.registry,"https://npm.pkg.github.com");
    assert.equal(await fs.readFile(path.join(unpack,"lib.js"),"utf8"),body);
    if (!upstream) {
      await assert.rejects(fs.stat(path.join(unpack,receiptName)),{code:"ENOENT"}); return;
    }
    const receipt = await verifyArtifactManifest(unpack);
    assert.equal(receipt.sourceCommit,null); assert.equal(receipt.sourceDirty,null);
    assert.equal(receipt.packageName,result.name);
    assert.equal(receipt.transform.upstreamSourceCommit,upstream.sourceCommit);
    assert.equal(receipt.transform.upstreamArchiveSha256,digest(await fs.readFile(archive)));
    assert.equal(receipt.transform.upstreamManifestSha256,digest(await fs.readFile(f(receiptName))));
  });
}
