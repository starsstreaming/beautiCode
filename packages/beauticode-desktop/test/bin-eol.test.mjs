import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const entries = [
  "packages/beauticode-desktop/bin/beauticode-desktop.mjs",
  "packages/beauticode-linux/bin/beauticode-linux.mjs",
];

function git(repo, args) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

test("bin entrypoints stay LF after autocrlf checkout", () => {
  const gitattributes = fs.readFileSync(path.join(repoRoot, ".gitattributes"));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "beauticode-bin-eol-"));
  try {
    const repo = path.join(tempRoot, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "-q"]);
    fs.writeFileSync(path.join(repo, ".gitattributes"), gitattributes);
    for (const entry of entries) {
      const target = path.join(repo, entry);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, entry), target);
    }
    git(repo, ["-c", "core.autocrlf=true", "add", ".gitattributes", ...entries]);
    const checkoutDir = path.join(tempRoot, "checkout");
    fs.mkdirSync(checkoutDir);
    const checkoutPrefix = checkoutDir + path.sep;
    git(repo, ["-c", "core.autocrlf=true", "checkout-index", "-a", "-f", `--prefix=${checkoutPrefix}`]);
    for (const entry of entries) {
      const content = fs.readFileSync(path.join(checkoutPrefix, entry), "utf8");
      assert.match(content, /\n/, `${entry} must contain LF`);
      assert.doesNotMatch(content, /\r/, `${entry} must not contain CR`);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
